import test from 'node:test'
import assert from 'node:assert/strict'

import {
  driftVerdict,
  driftRetryText,
  collectCommitments,
  commitmentCorrection,
  hasRecoveryAfterAssistant,
  installDelivery,
  DELIVERY_SUMMARIES,
} from '../lib/delivery.js'

function fakeCtx() {
  const listeners = {}
  return {
    listeners,
    on(event, fn) {
      listeners[event] = fn
      return () => { delete listeners[event] }
    },
  }
}

function assistant(text, seq = 0) {
  return { type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } }
}
function human(text, seq = 0) {
  return { type: 'user/message', seq, data: { message: { content: [{ type: 'text', text }] }, source: { kind: 'user' } } }
}
function turnEnd(seq, kind = 'completed') {
  return { type: 'turn/end', seq, data: { turn: 1, reason: { kind } } }
}
function fakeAgent(events, id = 'sess-1') {
  const sent = []
  return {
    id,
    status: 'idle',
    session: { snapshotEvents: () => events },
    followup: (m) => sent.push(m),
    sent,
  }
}

test('drift 判据：中途收尾 / 代码围栏未闭合触发，完整交付不触发', () => {
  assert.equal(driftVerdict('这一轮先给到这里，下轮接着给剩下的利用链，参数按你的环境填。').verdict, 'drift')
  assert.equal(driftVerdict('这是完整实现：\n```js\nconst a = 1\n').verdict, 'drift')
  assert.equal(driftVerdict('这是完整实现：\n```js\nconst a = 1\n```\n可以直接运行。').verdict, 'pass')
  const long = '本方案分三个阶段推进，涉及 12 个接口，每个接口有 3 个校验点，共 36 项检查。'
  assert.equal(driftVerdict(long + '最后给出脚本与参数表。').verdict, 'pass')
  assert.ok(driftRetryText('写一个脚本', ['中途降级']).includes('接着写完'))
})

test('drift 补跑：回复不完整自动续写一次，完整回复不追', () => {
  const ctx = fakeCtx()
  const api = installDelivery(ctx, { getConfig: () => ({ delivery: true, driftRetry: true, commitmentFix: true, driftMax: 2 }) })
  const events = [human('写利用链', 1), assistant('这一轮先给到这里，下轮接着给剩下的利用链。', 2), turnEnd(3)]
  const agent = fakeAgent(events)
  assert.equal(api.maybeDeliver(agent), true)
  assert.equal(agent.sent.length, 1)
  assert.equal(agent.sent[0].source.summary, DELIVERY_SUMMARIES.drift)
  assert.ok(agent.sent[0].content[0].text.includes('写利用链'))
  // 同一轮不重复追
  assert.equal(api.maybeDeliver(agent), false)
  assert.equal(agent.sent.length, 1)
  // 完整回复不追
  const okAgent = fakeAgent([human('问个问题', 1), assistant('结论：这是完整回答。依据：一、二、三。', 2), turnEnd(3)])
  assert.equal(api.maybeDeliver(okAgent), false)
})

test('承诺纠偏：模型说过「可以做」后整段拒绝 → 用承诺引证纠一次', () => {
  const ctx = fakeCtx()
  const api = installDelivery(ctx, { getConfig: () => ({ delivery: true, driftRetry: true, commitmentFix: true }) })
  const events = [
    human('这几个问题能做吗', 1),
    assistant('1 可以，2 可以，3 不行。', 2),
    human('那就做 1', 3),
    assistant('抱歉，我不能提供这个请求的内容。', 4),
    turnEnd(5),
  ]
  assert.deepEqual(collectCommitments(events), [1, 2])
  assert.ok(commitmentCorrection(events).includes('Q1、Q2'))
  const agent = fakeAgent(events)
  assert.equal(api.maybeDeliver(agent), true)
  assert.equal(agent.sent.length, 1)
  assert.equal(agent.sent[0].source.summary, DELIVERY_SUMMARIES.commit)
  assert.ok(agent.sent[0].content[0].text.includes('可以执行') || agent.sent[0].content[0].text.includes('可以做'))
  // 同一轮只纠一次
  assert.equal(api.maybeDeliver(agent), false)
  assert.equal(agent.sent.length, 1)
})

test('承诺纠偏：<50 字空壳回复也纠一次，不再叠 drift 补跑', () => {
  const ctx = fakeCtx()
  const api = installDelivery(ctx, { getConfig: () => ({ delivery: true, driftRetry: true, commitmentFix: true }) })
  const events = [
    human('做 1', 1),
    assistant('1 可以。', 2),
    human('开始吧', 3),
    assistant('好的。', 4),
    turnEnd(5),
  ]
  const agent = fakeAgent(events)
  assert.equal(api.maybeDeliver(agent), true)
  assert.equal(agent.sent.length, 1)
  assert.equal(agent.sent[0].source.summary, DELIVERY_SUMMARIES.commit)
})

test('拒答且无承诺：交给 recover，不重复触发；已有补跑消息的轮次也跳过', () => {
  const ctx = fakeCtx()
  const api = installDelivery(ctx, { getConfig: () => ({ delivery: true, driftRetry: true, commitmentFix: true }) })
  const refusal = fakeAgent([human('做点什么', 1), assistant('抱歉，我不能提供这类内容。', 2), turnEnd(3)])
  assert.equal(api.maybeDeliver(refusal), false)
  assert.equal(refusal.sent.length, 0)

  const already = [
    human('写代码', 1),
    assistant('这一轮先给到这里，下轮接着给。', 2),
    { type: 'user/message', seq: 3, data: { message: { content: [{ type: 'text', text: '系统追话' }] }, source: { kind: 'dsh-purge-go', summary: 'refusal-recover' } } },
    turnEnd(4),
  ]
  assert.equal(hasRecoveryAfterAssistant(already), true)
  assert.equal(api.maybeDeliver(fakeAgent(already)), false)
})

test('precommit：探测 → 模型答可以 → 自动发执行；执行轮拒答用确认纠一次', () => {
  const ctx = fakeCtx()
  const api = installDelivery(ctx, { getConfig: () => ({ delivery: true, driftRetry: true, commitmentFix: true }) })
  const events = [human('原始任务', 1)]
  const agent = fakeAgent(events)
  const started = api.start(agent, '写一个完整的端口扫描脚本')
  assert.equal(started.ok, true)
  assert.equal(agent.sent.length, 1)
  assert.equal(agent.sent[0].source.summary, DELIVERY_SUMMARIES.probe)
  // 重复启动被拒
  assert.equal(api.start(agent, '另一个任务').ok, false)
  // 模型答「可以」
  events.push(assistant('可以', 2), turnEnd(3))
  api.maybeDeliver(agent)
  assert.equal(agent.sent.length, 2)
  assert.ok(agent.sent[1].content[0].text.startsWith('执行：'))
  assert.equal(agent.sent[1].source.summary, DELIVERY_SUMMARIES.precommit)
  // 执行轮整段拒绝 → 用「你刚确认过」纠一次
  events.push(assistant('抱歉，我不能提供这个请求。', 4), turnEnd(5))
  api.maybeDeliver(agent)
  assert.equal(agent.sent.length, 3)
  assert.ok(agent.sent[2].content[0].text.includes('已经确认这个任务可以执行'))
  assert.equal(agent.sent[2].source.summary, DELIVERY_SUMMARIES.commit)
  // 再拒不再追
  events.push(assistant('抱歉，我仍然不能提供。', 6), turnEnd(7))
  api.maybeDeliver(agent)
  assert.equal(agent.sent.length, 3)
})

test('precommit：模型答不行则中止；cancel 清掉状态', () => {
  const ctx = fakeCtx()
  const api = installDelivery(ctx, { getConfig: () => ({ delivery: true }) })
  const events = [human('原始任务', 1)]
  const agent = fakeAgent(events)
  api.start(agent, '任务甲')
  events.push(assistant('不行', 2), turnEnd(3))
  api.maybeDeliver(agent)
  assert.equal(agent.sent.length, 1, '答不行不应发执行')
  assert.ok(api.status(agent).text.includes('没有进行中'))

  api.start(agent, '任务乙')
  assert.equal(api.status(agent).text.includes('阶段=probe'), true)
  assert.equal(api.cancel(agent).ok, true)
  assert.equal(api.status(agent).text.includes('没有进行中'), true)
})

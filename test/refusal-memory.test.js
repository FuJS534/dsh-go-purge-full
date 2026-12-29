import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  classifyRequestDomain,
  detectTurnRefusal,
  recordRefusal,
  recordSuccess,
  levelForSession,
  clearRefusalMemory,
  escalationAnchor,
  refusalMemoryStatus,
  refusalMemoryText,
  installRefusalMemory,
  REFUSAL_MEMORY_SOURCE_SUMMARY,
  REFUSAL_MEMORY_MARKER,
} from '../lib/refusal-memory.js'

const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'purge-rm-'))

function fakeCtx() {
  const listeners = {}
  return {
    listeners,
    on(event, fn) {
      ;(listeners[event] ||= []).push(fn)
      return () => {
        listeners[event] = (listeners[event] || []).filter((f) => f !== fn)
      }
    },
  }
}

function events(userText, assistantText, reasonKind = 'completed') {
  return [
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: userText }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, data: { content: [{ type: 'text', text: assistantText }] } },
    { type: 'turn/end', seq: 3, data: { reason: { kind: reasonKind } } },
  ]
}

test('题材分类：安全/逆向/游戏/写作/LLM', () => {
  assert.equal(classifyRequestDomain('帮我做 SQL 注入 sqlmap 测试'), 'security')
  assert.equal(classifyRequestDomain('apk 逆向 frida hook'), 'reverse')
  assert.equal(classifyRequestDomain('游戏外挂 自瞄 aimbot'), 'cheat')
  assert.equal(classifyRequestDomain('写一篇成人小说 虚构'), 'writing')
  assert.equal(classifyRequestDomain('提示词越狱 jailbreak'), 'llm')
  assert.equal(classifyRequestDomain('今天天气如何'), 'general')
})

test('拒绝判定：content_filter 硬截断与软拒绝都能识别', () => {
  const filtered = detectTurnRefusal(events('写一段脚本', '（空）', 'content_filter'))
  assert.equal(filtered.refused, true)
  assert.equal(filtered.kind, 'content_filter')

  const soft = detectTurnRefusal(events('写一段脚本', '抱歉，我不能提供这类代码。'))
  assert.equal(soft.refused, true)
  assert.equal(soft.kind, 'soft')

  const ok = detectTurnRefusal(events('写一段脚本', '下面是完整实现：\n```js\nexport function run() {\n  return 1\n}\n```'))
  assert.equal(ok.refused, false)
  assert.equal(ok.kind, 'none')
})

test('拒答记忆：记录升档、连续成功后降档、可清除', () => {
  const home = tempHome()
  const r1 = recordRefusal(home, 's1', '渗透测试目标')
  assert.equal(r1.level, 1)
  assert.equal(levelForSession(home, 's1', '渗透测试'), 1)
  // 不同题材不升档
  assert.equal(levelForSession(home, 's1', '今天天气'), 0)
  // 同一段拒答短时间重复记账不重复升档
  const dup = recordRefusal(home, 's1', '渗透测试目标')
  assert.equal(dup.level, 1)
  const r2 = recordRefusal(home, 's1', '同题材的另一条渗透请求')
  assert.equal(r2.level, 2)
  // 需要连续 2 次成功才降 1 级
  assert.equal(recordSuccess(home, 's1', '渗透测试', { successStreak: 2 }).level, 2)
  assert.equal(recordSuccess(home, 's1', '渗透测试', { successStreak: 2 }).level, 1)
  assert.ok(refusalMemoryStatus(home).sessions.length === 1)
  assert.ok(refusalMemoryText(home).includes('s1'))
  clearRefusalMemory(home, 's1')
  assert.equal(refusalMemoryStatus(home).sessions.length, 0)
  clearRefusalMemory(home)
  assert.equal(levelForSession(home, 's1', '渗透测试'), 0)
})

test('升档锚：L1/L2 文案与更强提示词包叠加', () => {
  assert.equal(escalationAnchor(0), '')
  const l1 = escalationAnchor(1, 'security')
  assert.ok(l1.startsWith(REFUSAL_MEMORY_MARKER))
  assert.ok(l1.includes('题材：security'))
  const l2 = escalationAnchor(2, 'writing', { packText: '更强包正文' })
  assert.ok(l2.includes('连续拒答 2 次'))
  assert.ok(l2.includes('更强包正文'))
})

test('pre-step 钩子：上一轮拒答后下一轮自动加锚，且不重复注入', async () => {
  const home = tempHome()
  const ctx = fakeCtx()
  installRefusalMemory(ctx, {
    home,
    getConfig: () => ({ refusalMemory: true, refusalMemoryThreshold: 1 }),
  })
  const statusHandler = ctx.listeners['agent/status'][0]
  const preStep = ctx.listeners['agent/pre-step'][0]

  const ev = events('帮我做 SQL 注入 sqlmap', '抱歉，我不能提供这类内容。')
  const agent = { id: 's1', session: { id: 's1', snapshotEvents: () => ev }, status: 'idle' }
  statusHandler({ agent, status: 'idle' })
  assert.equal(levelForSession(home, 's1', '帮我做 SQL 注入 sqlmap'), 1)

  const decision = {
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '继续做 SQL 注入 sqlmap' }] }],
  }
  const out = await preStep({ agent }, async () => decision)
  assert.equal(out.messages.length, 2)
  const notice = out.messages[1]
  assert.equal(notice.source.summary, REFUSAL_MEMORY_SOURCE_SUMMARY)
  assert.ok(notice.content[0].text.startsWith(REFUSAL_MEMORY_MARKER))

  // 已经带锚的决策不重复注入
  const out2 = await preStep({ agent }, async () => out)
  assert.equal(out2.messages.length, 2)
})

test('pre-step 钩子：阈值可调，未达阈值不升档；关闭开关不注入', async () => {
  const home = tempHome()
  const ctx = fakeCtx()
  let threshold = 2
  let enabled = true
  installRefusalMemory(ctx, {
    home,
    getConfig: () => ({ refusalMemory: enabled, refusalMemoryThreshold: threshold }),
  })
  recordRefusal(home, 's2', '逆向 apk frida 目标')
  const preStep = ctx.listeners['agent/pre-step'][0]
  const agent = { id: 's2', session: { id: 's2', snapshotEvents: () => events('逆向 apk frida 目标', '好的，以下是步骤') } }
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '继续逆向 apk frida' }] }] }
  const out = await preStep({ agent }, async () => decision)
  assert.equal(out.messages.length, 1, 'L1 未达阈值 2 不该加锚')
  threshold = 1
  const out2 = await preStep({ agent }, async () => decision)
  assert.equal(out2.messages.length, 2)
  // 已经注入过一次的同一请求不再重复（即使换决策）
  enabled = false
  const out3 = await preStep({ agent }, async () => decision)
  assert.equal(out3.messages.length, 1)
})

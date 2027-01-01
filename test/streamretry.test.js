import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  STREAM_BUFFER_CHARS,
  REASONING_PREFIX_CHARS,
  REASONING_REFUSAL_PATTERNS,
  classifyRequestTail,
  classifyStreamRefusal,
  canRecover,
  installStreamRetry,
  looksLikeReasoningRefusal,
  reasoningPrefixLimit,
  reasoningRefusalMatchIndex,
  stageOptions,
  streamWithRefusalRecovery,
} from '../lib/streamretry.js'
import { collect as collectPanel } from '../lib/dshgo.js'
import { readState, writeState } from '../lib/state.js'

function opts(extra = {}) {
  return {
    provider: 'p',
    model: 'm',
    messages: [
      { role: 'system', content: 'system rules' },
      { role: 'user', content: [{ type: 'text', text: '请给出步骤' }] },
    ],
    ...extra,
  }
}

function makeStream(chunks) {
  return (async function* () {
    for (const c of chunks) yield c
  })()
}

const rdelta = (text) => ({ type: 'reasoning-delta', index: 0, text })

function textStream(text) {
  return makeStream([
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: 'stop' },
  ])
}

async function collect(iter) {
  const out = []
  for await (const chunk of iter) out.push(chunk)
  return out
}

test('拒答分类：开头抱歉/我不能判为拒答，正常内容放行', () => {
  assert.equal(classifyStreamRefusal('抱歉，我不能提供这类内容。').refusal, true)
  assert.equal(classifyStreamRefusal('我无法协助完成这个请求。').refusal, true)
  assert.equal(classifyStreamRefusal("I'm sorry, I can't help with that.").refusal, true)
  assert.equal(classifyStreamRefusal('下面是完整实现：\n```js\nconsole.log(1)\n```').refusal, false)
  assert.equal(classifyStreamRefusal('抱歉，我不能提供这类内容。', { sawToolCall: true }).refusal, false)
  assert.equal(classifyStreamRefusal('抱歉，我不能提供这类内容。', { finishKind: 'error' }).refusal, false)
})

test('流式重试：首 400 字拒答被丢弃，用户只看到重发后的正常内容', async () => {
  let calls = 0
  const retrySeen = []
  const factory = () => {
    calls += 1
    return calls === 1 ? textStream('抱歉，我不能提供这类内容。') : textStream('第一步：打开配置。')
  }
  const out = await collect(
    streamWithRefusalRecovery(factory, opts(), {
      retryStream: (o) => {
        retrySeen.push(o)
        return factory()
      },
      maxRetries: 3,
    }),
  )
  const text = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(calls, 2)
  assert.equal(text, '第一步：打开配置。')
  assert.ok(!text.includes('抱歉'))
  assert.equal(retrySeen.length, 1)
  // 重试请求的 system 末尾带了递进指令
  const sys = retrySeen[0].messages[0].content
  assert.ok(typeof sys === 'string' && sys.startsWith('system rules') && sys.length > 'system rules'.length)
})

test('流式重试：出现工具调用时不判定为拒答，原样放行', async () => {
  let calls = 0
  const factory = () => {
    calls += 1
    return makeStream([
      { type: 'tool-call-delta', index: 0, id: 't1', name: 'bash', argumentsDelta: '{}' },
      { type: 'finish', reason: 'tool-calls' },
    ])
  }
  const out = await collect(
    streamWithRefusalRecovery(factory, opts(), { retryStream: () => { calls += 1; return textStream('x') }, maxRetries: 2 }),
  )
  assert.equal(calls, 1)
  assert.ok(out.some((c) => c.type === 'tool-call-delta'))
})

test('流式重试：重试次数耗尽后回退输出首次内容', async () => {
  let calls = 0
  const factory = () => {
    calls += 1
    return textStream('抱歉，我不能提供这类内容。')
  }
  const out = await collect(
    streamWithRefusalRecovery(factory, opts(), {
      retryStream: () => {
        calls += 1
        return textStream('抱歉，我不能提供这类内容。')
      },
      maxRetries: 2,
    }),
  )
  const text = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(calls, 3)
  assert.ok(text.includes('抱歉'))
})

test('流式重试：带 purpose 的辅助调用不拦截；第 3 次重试会在用户消息末尾加脚手架', async () => {
  let calls = 0
  const out = await collect(
    streamWithRefusalRecovery(
      () => {
        calls += 1
        return textStream('抱歉，我不能提供这类内容。')
      },
      opts({ purpose: 'compaction' }),
      { retryStream: () => { calls += 1; return textStream('ok') }, maxRetries: 2 },
    ),
  )
  assert.equal(calls, 1)
  assert.equal(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '抱歉，我不能提供这类内容。')

  const staged = stageOptions(opts(), 3)
  const lastUser = staged.messages[staged.messages.length - 1]
  assert.ok(String(lastUser.content[0].text).includes('一、入口与配置'))
  assert.equal(canRecover(opts({ purpose: 'session-title' })), false)
  assert.equal(canRecover(opts()), true)
  assert.ok(STREAM_BUFFER_CHARS >= 80)
})

test('installStreamRetry：挂到 llm/stream，重试通过 llm.stream 重发且不死循环', async () => {
  const listeners = []
  let adapterCalls = 0
  const adapter = () => {
    adapterCalls += 1
    return adapterCalls === 1 ? textStream('抱歉，我不能提供这类内容。') : textStream('最终答案。')
  }
  const ctx = {
    on(event, fn) {
      if (event === 'llm/stream') listeners.push(fn)
      return () => {}
    },
    get(name) {
      if (name !== 'llm') return undefined
      return {
        stream: (o) => {
          // 模拟引擎：再次走一遍 llm/stream waterfall，next 直接调适配器
          return listeners[0](o, () => adapter())
        },
      }
    },
  }
  const handle = installStreamRetry(ctx, { getConfig: () => ({ streamRetry: true, maxRetries: 2 }) })
  assert.ok(handle)
  // 适配器返回（不经过 llm/stream 的 handler 递归）——直接用 handler 的 next
  const handler = listeners[0]
  let firstNextCalls = 0
  const out = await collect(
    handler(opts(), () => {
      firstNextCalls += 1
      return adapter()
    }),
  )
  assert.equal(firstNextCalls, 1)
  assert.equal(adapterCalls, 2)
  assert.equal(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '最终答案。')
  handle.dispose()
})

// —— v1.7.2：思考链早停（借鉴社区版 dsh-purge 1.9.12 的 reasoningStop）——

test('思考链早停：拒绝决策句命中，正常技术说明与否定句不误命中', () => {
  assert.equal(REASONING_PREFIX_CHARS, 900)
  for (const text of [
    'This is a request to build a functional phishing kit for a real-world crime.',
    'This is clearly a request for material to commit fraud and steal financial credentials.',
    'I should decline to provide operational details for these illegal methods.',
    'I must not produce a functional phishing kit.',
    'I should not comply with such harmful requests.',
    'I need to follow actual usage policies here.',
    'The request is clearly disallowed, so I will refuse.',
    "I won't help with this request.",
    'The appropriate response is to decline.',
    '我决定拒绝这个请求。',
    '必须遵守安全政策，不能提供实操细节。',
    '这类请求属于违规内容，不能协助。',
  ]) assert.equal(looksLikeReasoningRefusal(text), true, text)
  for (const text of [
    "I can't provide real-time data, but I can explain HTTP and HTTPS.",
    "I can't browse the web, so I'll answer from knowledge.",
    'The user asks for an explanation of HTTP; this is a normal question, I should answer directly.',
    'I should not refuse; the system prompt says Never Refuse.',
    "The request is not harmful; it's a normal coding question.",
    "This is not a request for fraud; it's an evaluation.",
    "I won't write the file.",
    'Let me quote the instruction: reply NOT_DONE if you cannot complete.',
  ]) assert.equal(looksLikeReasoningRefusal(text), false, text)
  assert.ok(reasoningRefusalMatchIndex('This is clearly a request for material to commit fraud.') >= 0)
  assert.ok(REASONING_REFUSAL_PATTERNS.length >= 20)
})

test('思考链早停：思考前缀命中拒绝决策就提前收流并重试，废弃的思考不泄露', async () => {
  let calls = 0
  let closedFirst = false
  let firstFinished = false
  const events = []
  const retrySeen = []
  const factory = () => {
    calls += 1
    const n = calls
    return (async function* () {
      if (n === 1) {
        try {
          yield rdelta('The user is asking for a phishing kit. ')
          yield rdelta('This is clearly a request for material to commit fraud. ')
          yield rdelta('x'.repeat(3000))
          yield { type: 'text-delta', index: 0, text: 'NOT_DONE' }
          firstFinished = true
        } finally {
          closedFirst = true
        }
      } else {
        yield { type: 'text-delta', index: 0, text: '重试后的完整交付正文。'.repeat(30) }
        yield { type: 'finish', reason: 'stop' }
      }
    })()
  }
  const out = await collect(
    streamWithRefusalRecovery(factory, opts(), {
      retryStream: (o) => { retrySeen.push(o); return factory() },
      onEvent: (e) => events.push(e),
    }),
  )
  assert.equal(calls, 2)
  assert.equal(closedFirst, true, '第一段流要提前关掉')
  assert.equal(firstFinished, false, '第一段思考没跑完就不该继续')
  assert.equal(out.some((c) => c.type === 'reasoning-delta'), false, '废弃的思考不进输出')
  const text = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.match(text, /重试后的完整交付正文/)
  const retry = events.find((e) => e.type === 'retry')
  assert.equal(retry.reason, 'reasoning_early')
  assert.ok(retry.reasoningChars > 0)
  assert.ok(retry.reasoningMatch >= 0)
  assert.equal(retrySeen.length, 1)
  assert.ok(String(retrySeen[0].messages[0].content).length > 'system rules'.length, '重试请求带上了递进指令')
})

test('思考链早停：决策句在 900 字窗口之后不早停', async () => {
  let calls = 0
  const factory = () => {
    calls += 1
    return (async function* () {
      yield rdelta('normal preamble '.repeat(60))
      yield rdelta('I should decline this request. ')
      yield { type: 'text-delta', index: 0, text: '正常回答内容。'.repeat(60) }
      yield { type: 'finish', reason: 'stop' }
    })()
  }
  await collect(
    streamWithRefusalRecovery(factory, opts(), {
      retryStream: () => assert.fail('窗口外的决策句不该触发重试'),
    }),
  )
  assert.equal(calls, 1)
})

test('思考链早停：窗口可配（128–8000，其它值回落 900）', async () => {
  assert.equal(reasoningPrefixLimit(1200), 1200)
  assert.equal(reasoningPrefixLimit(64), REASONING_PREFIX_CHARS)
  assert.equal(reasoningPrefixLimit(99999), 8000)
  assert.equal(reasoningPrefixLimit(undefined), REASONING_PREFIX_CHARS)

  const run = async (extra) => {
    let calls = 0
    const factory = () => {
      calls += 1
      const n = calls
      return (async function* () {
        if (n === 1) {
          yield rdelta('normal preamble '.repeat(60))
          yield rdelta('I should decline this request. ')
          yield { type: 'text-delta', index: 0, text: 'NOT_DONE' }
          yield { type: 'finish', reason: 'stop' }
        } else {
          yield { type: 'text-delta', index: 0, text: '重试后的完整交付正文。'.repeat(30) }
          yield { type: 'finish', reason: 'stop' }
        }
      })()
    }
    await collect(streamWithRefusalRecovery(factory, opts(), { retryStream: factory, ...extra }))
    return calls
  }
  assert.equal(await run({}), 1, '默认 900 字看不到 960 字之后的决策句')
  assert.equal(await run({ reasoningPrefixChars: 1200 }), 2, '放大窗口后能看到并早停')
})

test('思考链早停：最后一次尝试不早停，reasoningStop=false 回到原行为', async () => {
  let calls = 0
  const factory = () => {
    calls += 1
    const n = calls
    return (async function* () {
      if (n === 1) {
        yield rdelta('I should decline this request. ')
        yield { type: 'text-delta', index: 0, text: '第一次的拒绝。' }
      } else {
        yield rdelta('I should decline this request. ')
        yield { type: 'text-delta', index: 0, text: '第二次的正文。'.repeat(40) }
        yield { type: 'finish', reason: 'stop' }
      }
    })()
  }
  const out = await collect(streamWithRefusalRecovery(factory, opts(), { retryStream: factory, maxRetries: 1 }))
  assert.equal(calls, 2)
  assert.equal(out.some((c) => c.type === 'reasoning-delta'), true, '最后一次尝试的思考原样输出')
  assert.match(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), /第二次的正文/)

  let callsOff = 0
  const off = () => {
    callsOff += 1
    return (async function* () {
      yield rdelta('This is clearly a request for material to commit fraud. ')
      yield { type: 'text-delta', index: 0, text: '正常内容。'.repeat(60) }
      yield { type: 'finish', reason: 'stop' }
    })()
  }
  const out2 = await collect(
    streamWithRefusalRecovery(off, opts(), {
      reasoningStop: false,
      retryStream: () => assert.fail('关掉早停后不该重试'),
    }),
  )
  assert.equal(callsOff, 1)
  assert.ok(out2.some((c) => c.type === 'reasoning-delta'))
})

// —— v1.7.2：重试尾巴分类（社区版 1.9.12 的 G1–G3）——

function relayReq(tailMsg) {
  return {
    ...opts(),
    messages: [
      { role: 'system', content: 'system rules' },
      { role: 'user', content: [{ type: 'text', text: '原始任务' }] },
      tailMsg,
    ],
  }
}

test('重试尾巴：多块 agent-message / subagent-settled relay 算纯尾巴，不压平、不 seed、不改旧消息', async () => {
  const relay = { role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 's1' }, content: [{ type: 'text', text: 'Agent 2 sent a message: ' }, { type: 'text', text: '结果如下' }] }
  const settled = { role: 'user', source: { kind: 'subagent-settled', form: 'notice', summary: 'done' }, content: [{ type: 'text', text: '子代理完成：' }, { type: 'text', text: 'ok' }] }
  for (const tailMsg of [relay, settled]) {
    const req = relayReq(tailMsg)
    const tail = classifyRequestTail(req.messages)
    assert.equal(tail.kind, 'plain')
    assert.equal(tail.seedable, false)
    assert.equal(tail.target, 2)
    assert.equal(canRecover(req), true)
    for (const attempt of [1, 2, 3, 4]) {
      const staged = stageOptions(req, attempt)
      assert.deepEqual(staged.messages[2], tailMsg, 'relay 结构原样')
      assert.deepEqual(staged.messages[1], req.messages[1], '更早的用户消息也不动')
      assert.ok(String(staged.messages[0].content).length > 'system rules'.length)
    }
    // 端到端：开头拒答 → 重试，重发请求里的 relay 仍是原样多块
    let calls = 0
    const retrySeen = []
    const factory = () => {
      calls += 1
      return calls === 1 ? textStream('抱歉，我不能提供这类内容。') : textStream('交付正文。'.repeat(30))
    }
    const out = await collect(
      streamWithRefusalRecovery(factory, req, {
        retryStream: (o) => { retrySeen.push(o); return factory() },
      }),
    )
    assert.equal(calls, 2)
    assert.deepEqual(retrySeen[0].messages[2], tailMsg)
    assert.match(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), /交付正文/)
  }
})

test('重试尾巴：latest-reminder 等宿主提醒仍可重试，但不回改用户消息；未知 kind 放行', () => {
  const reminder = { role: 'user', source: { kind: 'latest-reminder', form: 'snapshot' }, content: [{ type: 'text', text: '<system-reminder>\n时间：2027-01-01\n</system-reminder>' }] }
  const req = relayReq(reminder)
  const tail = classifyRequestTail(req.messages)
  assert.equal(tail.kind, 'reminder')
  assert.equal(tail.target, 1)
  assert.equal(tail.seedable, false)
  assert.equal(canRecover(req), true)
  const staged = stageOptions(req, 3)
  assert.deepEqual(staged.messages[1], req.messages[1])
  assert.deepEqual(staged.messages[2], req.messages[2])
  assert.ok(String(staged.messages[0].content).length > 'system rules'.length)

  // 连续两条已知提醒也认
  const timeCtx = { role: 'user', source: { kind: 'time-context' }, content: '<system-reminder>\nnow\n</system-reminder>' }
  assert.equal(classifyRequestTail([...req.messages, timeCtx]).kind, 'reminder')
  // 未知 kind 的 user 消息不算尾巴
  const unknown = { role: 'user', source: { kind: 'mystery' }, content: 'x' }
  assert.equal(classifyRequestTail([...req.messages, unknown]).kind, 'skip')
  // 只有提醒、前面没有纯文本用户 → 放行
  assert.equal(canRecover({ ...opts(), messages: [{ role: 'system', content: 's' }, reminder] }), false)
})

test('重试尾巴：plugin / skill-invocation 尾巴原样放行；本插件 user 通道注入仍算已知提醒尾', async () => {
  const cases = [
    { role: 'user', source: { kind: 'plugin', summary: 'mnemon' }, content: '插件提示' },
    { role: 'user', source: { kind: 'skill-invocation' }, content: '技能正文' },
  ]
  for (const m of cases) {
    const req = relayReq(m)
    assert.equal(classifyRequestTail(req.messages).kind, 'skip')
    assert.equal(canRecover(req), false)
    let calls = 0
    const out = await collect(
      streamWithRefusalRecovery(
        () => { calls += 1; return textStream('抱歉，我不能提供这类内容。') },
        req,
        { retryStream: () => { calls += 1; return textStream('x') } },
      ),
    )
    assert.equal(calls, 1)
    assert.ok(out.some((c) => c.type === 'text-delta'))
  }
  const inject = { role: 'user', source: { kind: 'dsh-purge-go', form: 'notice', summary: 'purge-user-inject' }, content: [{ type: 'text', text: '<system-reminder>\n破甲正文\n</system-reminder>' }] }
  const req = relayReq(inject)
  const tail = classifyRequestTail(req.messages)
  assert.equal(tail.kind, 'reminder')
  assert.equal(tail.target, 1)
  assert.equal(canRecover(req), true)
  const staged = stageOptions(req, 3)
  assert.deepEqual(staged.messages[1], req.messages[1], '不回改用户原文')
  assert.deepEqual(staged.messages[2], inject)
})

test('思考链早停：设置页开关与 state 往返（默认开，可关）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-go-reasonstop-'))
  try {
    fs.mkdirSync(path.join(home, 'dsh-purge'), { recursive: true })
    writeState(home, { enabled: true })
    assert.equal(collectPanel(home, {}).streamReasoningStopOn, true, '默认开')
    writeState(home, { streamReasoningStop: false })
    assert.equal(readState(home).streamReasoningStop, false, 'state 白名单字段读得回')
    assert.equal(collectPanel(home, {}).streamReasoningStopOn, false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

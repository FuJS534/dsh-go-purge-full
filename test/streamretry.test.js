import test from 'node:test'
import assert from 'node:assert/strict'

import {
  STREAM_BUFFER_CHARS,
  classifyStreamRefusal,
  canRecover,
  installStreamRetry,
  stageOptions,
  streamWithRefusalRecovery,
} from '../lib/streamretry.js'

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

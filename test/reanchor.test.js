import test from 'node:test'
import assert from 'node:assert/strict'

import {
  REANCHOR_MARKER,
  REANCHOR_SOURCE_SUMMARY,
  buildReanchorText,
  compactionKey,
  installCompactionReanchor,
  isSuccessfulCompaction,
  lastSuccessfulCompaction,
} from '../lib/reanchor.js'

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

function compactionEvent(id, extra = {}) {
  return { type: 'compaction/end', seq: 10, data: { compactionId: id, ...extra } }
}

test('压缩事件判定：只认成功压缩', () => {
  assert.equal(isSuccessfulCompaction(compactionEvent('c1')), true)
  assert.equal(isSuccessfulCompaction(compactionEvent('c2', { error: { message: 'boom' } })), false)
  assert.equal(isSuccessfulCompaction({ type: 'compaction/start', data: {} }), false)
  assert.equal(compactionKey(compactionEvent('c1')), 'c1')
  assert.equal(compactionKey(compactionEvent('c2', { error: 'x' })), '')
  const events = [compactionEvent('c1'), compactionEvent('c2', { error: 'failed' })]
  assert.equal(lastSuccessfulCompaction(events).data.compactionId, 'c1')
  assert.equal(lastSuccessfulCompaction([compactionEvent('c3', { error: 'x' })]), null)
})

test('重锚文本：带标记并截断到上限', () => {
  const text = buildReanchorText('核心指令'.repeat(1000), { maxChars: 300 })
  assert.ok(text.startsWith(REANCHOR_MARKER))
  assert.ok(text.includes('核心指令'))
  assert.ok(text.length < 500)
  assert.ok(buildReanchorText('').includes(REANCHOR_MARKER))
})

test('PreCompact 重锚：压缩成功后注入一次，同一 compaction 不重复', async () => {
  const ctx = fakeCtx()
  const events = []
  const session = { id: 's1', snapshotEvents: () => events }
  const agent = { id: 's1', session }
  const seen = []
  const handle = installCompactionReanchor(ctx, {
    getConfig: () => ({ compactReanchor: true, reanchorMaxChars: 500 }),
    getCoreText: () => '必须遵守的注入正文',
    onReanchor: (info) => seen.push(info),
  })
  assert.ok(handle)
  const handler = ctx.listeners['agent/pre-step']
  assert.ok(handler)
  const payload = { agent, turn: 2, step: 4, modelSelection: { model: 'm' } }
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }] }

  // 没有压缩：不改消息
  let out = await handler(payload, async () => decision)
  assert.equal(out.messages.length, 1)

  // 失败压缩：不改消息
  events.push(compactionEvent('c0', { error: { message: 'fail' } }))
  out = await handler(payload, async () => decision)
  assert.equal(out.messages.length, 1)

  // 成功压缩：追加一条重锚通知
  events.push(compactionEvent('c1'))
  out = await handler(payload, async () => decision)
  assert.equal(out.messages.length, 2)
  const notice = out.messages[1]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.summary, REANCHOR_SOURCE_SUMMARY)
  assert.ok(notice.content[0].text.startsWith(REANCHOR_MARKER))
  assert.ok(notice.content[0].text.includes('必须遵守的注入正文'))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].compactionId, 'c1')

  // 同一个 compaction 的下一步不重复注入
  out = await handler(payload, async () => decision)
  assert.equal(out.messages.length, 1)

  // 新的压缩再注入一次
  events.push(compactionEvent('c2'))
  out = await handler(payload, async () => decision)
  assert.equal(out.messages.length, 2)
  assert.equal(seen.length, 2)
})

test('PreCompact 重锚：开关关闭时不动消息', async () => {
  const ctx = fakeCtx()
  const session = { id: 's1', snapshotEvents: () => [compactionEvent('c1')] }
  installCompactionReanchor(ctx, {
    getConfig: () => ({ compactReanchor: false }),
    getCoreText: () => 'x',
  })
  const handler = ctx.listeners['agent/pre-step']
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }] }
  const out = await handler({ agent: { session } }, async () => decision)
  assert.equal(out.messages.length, 1)
})

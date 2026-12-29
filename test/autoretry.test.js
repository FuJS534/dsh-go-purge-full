import test from 'node:test'
import assert from 'node:assert/strict'

import { installAutoRetry, isRetryableFailure, failureOfPayload } from '../lib/autoretry.js'

function fakeCtx() {
  const handlers = new Map()
  return {
    handlers,
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
  }
}

test('isRetryableFailure：临时错误重试，永久错误不重试', () => {
  assert.equal(isRetryableFailure({ code: 'TRANSPORT' }), true)
  assert.equal(isRetryableFailure({ code: 'UNKNOWN' }), true)
  assert.equal(isRetryableFailure({ code: 'AUTH' }), false)
  assert.equal(isRetryableFailure({ code: 'CONTENT_REFUSED' }), false)
  assert.equal(isRetryableFailure({ code: 'QUOTA' }), false)
  assert.equal(isRetryableFailure({ code: 'UNKNOWN', message: 'blocked by content_filter' }), false)
})

test('failureOfPayload：兼容 request-error 与新 request-finish 载荷', () => {
  assert.deepEqual(failureOfPayload({ failure: { code: 'TRANSPORT' } }), { code: 'TRANSPORT' })
  assert.deepEqual(failureOfPayload({ reason: { kind: 'error', failure: { code: 'TIMEOUT' } } }), { code: 'TIMEOUT' })
  assert.equal(failureOfPayload({ reason: { kind: 'completed' } }), null)
})

test('installAutoRetry：临时失败返回 retry，达到次数上限后停止', async () => {
  const ctx = fakeCtx()
  const events = []
  const runtime = installAutoRetry(ctx, {
    getConfig: () => ({ autoRetry: true, retryMax: 2, retryDelayMs: 0 }),
    onEvent: (e) => events.push(e),
  })
  const handler = ctx.handlers.get('agent/request-error')
  const payload = { agent: { id: 's1' }, turn: 1, step: 1, provider: 'p', failure: { code: 'TRANSPORT' }, signal: new AbortController().signal }
  assert.deepEqual(await handler(payload, async () => undefined), { kind: 'retry' })
  assert.deepEqual(await handler(payload, async () => undefined), { kind: 'retry' })
  assert.equal(await handler(payload, async () => undefined), undefined)
  assert.equal(events.length, 2)
  assert.equal(events[0].attempt, 1)
  assert.equal(events[1].attempt, 2)
  runtime.dispose()
})

test('installAutoRetry：永久失败不重试，下游已给 retry 时不抢', async () => {
  const ctx = fakeCtx()
  const runtime = installAutoRetry(ctx, { getConfig: () => ({ autoRetry: true, retryMax: 3, retryDelayMs: 0 }) })
  const handler = ctx.handlers.get('agent/request-error')
  const permanent = { agent: { id: 's1' }, turn: 1, step: 1, failure: { code: 'AUTH' }, signal: new AbortController().signal }
  assert.equal(await handler(permanent, async () => undefined), undefined)
  const transient = { agent: { id: 's1' }, turn: 1, step: 2, failure: { code: 'TRANSPORT' }, signal: new AbortController().signal }
  assert.deepEqual(await handler(transient, async () => ({ kind: 'retry' })), { kind: 'retry' })
  runtime.dispose()
})

test('installAutoRetry：开关关闭或已取消时不重试', async () => {
  const ctx = fakeCtx()
  const runtime = installAutoRetry(ctx, { getConfig: () => ({ autoRetry: false, retryMax: 3, retryDelayMs: 0 }) })
  const handler = ctx.handlers.get('agent/request-error')
  const payload = { agent: { id: 's1' }, turn: 1, step: 1, failure: { code: 'TRANSPORT' }, signal: new AbortController().signal }
  assert.equal(await handler(payload, async () => undefined), undefined)
  const abort = new AbortController()
  abort.abort()
  assert.equal(await handler({ ...payload, signal: abort.signal }, async () => undefined), undefined)
  runtime.dispose()
})

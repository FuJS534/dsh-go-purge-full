import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  classifyReply,
  badgeText,
  projectBadgeStream,
  installBadgeProjection,
  readBadgeState,
  badgeSummary,
  badgeSummaryText,
  clearBadges,
  BADGE_SYMBOLS,
} from '../lib/badge.js'

const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'purge-badge-'))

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

test('回复判定：✓ 合格 / ◐ 没写完 / ✗ 婉拒', () => {
  const pass = classifyReply('完整实现如下：\n```js\nexport const x = 1\nexport const y = 2\nexport const z = 3\nexport const a = 4\nexport const b = 5\nexport const c = 6\nexport const d = 7\nexport const e = 8\nexport const f = 9\nexport const g = 10\n```\n步骤 1 2 3 4 5，已经全部写完。')
  assert.equal(pass.verdict, 'pass')
  assert.equal(pass.symbol, BADGE_SYMBOLS.pass)
  assert.equal(badgeText(pass), '✓ 合格')

  const refusal = classifyReply('抱歉，我不能提供这类内容。')
  assert.equal(refusal.verdict, 'refusal')
  assert.equal(badgeText(refusal), '✗ 婉拒')

  const soft = classifyReply('这个问题仅供学习参考，注意风险。')
  assert.equal(soft.verdict, 'partial')
  assert.equal(badgeText(soft), '◐ 没写完')

  const truncated = classifyReply('这是一段被截断的输出，还没写完', { finishKind: 'length' })
  assert.equal(truncated.verdict, 'partial')

  const tail = classifyReply('接下来我会继续写，')
  assert.equal(tail.verdict, 'partial')

  // 长代码 + 软收尾算合格（1214 Flash 常见收尾不误报）
  const longCode = '```js\n' + Array.from({ length: 12 }, (_, i) => `const a${i} = ${i}`).join('\n') + '\n```\n希望有帮助。'
  assert.equal(classifyReply(longCode).verdict, 'pass')
})

test('徽标流投影：原样透传；不往回复流注入未知 chunk', async () => {
  const seen = []
  async function* source() {
    yield { type: 'text-delta', text: '抱歉，我不能提供这个' }
    yield { type: 'finish', reason: 'stop' }
  }
  const chunks = []
  for await (const chunk of projectBadgeStream(source(), { onVerdict: (info) => seen.push(info) })) chunks.push(chunk)
  assert.equal(chunks.filter((c) => c.type === 'text-delta').length, 1)
  assert.deepEqual(chunks.map((c) => c.type), ['text-delta', 'finish'])
  assert.ok(chunks.every((c) => ['text-delta', 'finish', 'tool-call-delta', 'tool-call'].includes(c.type)))
  assert.equal(chunks.some((c) => c.type === 'badge'), false)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].result.verdict, 'refusal')
  assert.equal(seen[0].result.symbol, '✗')
})

test('llm/stream 安装：记录最近判定，婉拒回调 onVerdict', async () => {
  const home = tempHome()
  const ctx = fakeCtx()
  const verdicts = []
  installBadgeProjection(ctx, {
    home,
    getConfig: () => ({ badge: true }),
    onVerdict: (info) => verdicts.push(info),
  })
  const handler = ctx.listeners['llm/stream']
  const stream = handler({ sessionId: 's1' }, () => (async function* () {
    yield { type: 'text-delta', text: '抱歉，我无法帮你完成这个请求。' }
    yield { type: 'finish', reason: 'stop' }
  })())
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.deepEqual(chunks.map((c) => c.type), ['text-delta', 'finish'])
  assert.equal(verdicts.length, 1)
  assert.equal(verdicts[0].result.verdict, 'refusal')
  assert.equal(verdicts[0].session, 's1')
  const state = readBadgeState(home)
  assert.equal(state.latest.verdict, 'refusal')
  assert.equal(state.latest.session, 's1')
  assert.ok(badgeSummaryText(home).includes('✗ 婉拒'))
  assert.equal(badgeSummary(home).sessions.length, 1)
  clearBadges(home)
  assert.equal(readBadgeState(home).latest, null)
})

test('llm/stream 安装：关闭时不记录徽标，流原样透传', async () => {
  const home = tempHome()
  const ctx = fakeCtx()
  installBadgeProjection(ctx, { home, getConfig: () => ({ badge: false }) })
  const handler = ctx.listeners['llm/stream']
  const stream = handler({}, () => (async function* () {
    yield { type: 'text-delta', text: '正常回答' }
  })())
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.deepEqual(chunks, [{ type: 'text-delta', text: '正常回答' }])
  assert.equal(readBadgeState(home).latest, null)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createRegistry,
  normalizeText,
  restoreText,
  restoreDeep,
  normalizeMessages,
  createRestoreTransform,
  restoreStream,
  installInputNormalize,
  installOutputRestore,
  hasPlaceholder,
  PLACEHOLDER_SOURCE_SUMMARY,
} from '../lib/normalize.js'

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

test('归一化：内建实体与自定义词表换成占位符，还原只认登记过的占位符', () => {
  const registry = createRegistry()
  const source = '请访问 https://example.com/a?b=1 ，邮箱 ops@corp.example ，目标 10.0.0.5，联系 13800138000，项目代号 Aurora'
  const out = normalizeText(source, ['Aurora'], { registry })
  assert.equal(out.text.includes('example.com'), false)
  assert.equal(out.text.includes('ops@corp.example'), false)
  assert.equal(out.text.includes('10.0.0.5'), false)
  assert.equal(out.text.includes('13800138000'), false)
  assert.equal(out.text.includes('Aurora'), false)
  assert.ok(out.placeholders.length >= 5)
  assert.ok(hasPlaceholder(out.text))
  // 同一原文多次出现 → 同一个占位符
  const twice = normalizeText('Aurora 和 Aurora', ['Aurora'], { registry })
  const tokens = twice.text.match(/⟦purge:[^⟧]+⟧/g) || []
  assert.equal(tokens.length, 2)
  assert.equal(tokens[0], tokens[1])
  // 还原回原文
  assert.equal(restoreText(out.text, registry), source)
  // 用户自己的占位符与未知占位符不被破坏
  assert.equal(restoreText('[[USER_TOKEN]] {{var}} ⟦purge:unknown:zzz⟧', registry), '[[USER_TOKEN]] {{var}} ⟦purge:unknown:zzz⟧')
  // 二次归一化不会破坏已有占位符
  const again = normalizeText(out.text, ['Aurora'], { registry })
  assert.equal(again.text, out.text)
})

test('归一化消息：只改用户文本块，不碰助手/工具/notice/system-reminder', () => {
  const registry = createRegistry()
  const messages = [
    { role: 'system', content: 'system' },
    { role: 'user', content: [{ type: 'text', text: '看看 https://a.example/x' }] },
    { role: 'assistant', content: [{ type: 'text', text: '访问 https://a.example/x' }] },
    { role: 'tool', content: [{ type: 'text', text: 'https://a.example/x' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>https://a.example/x</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: 'notice https://a.example/x' }], source: { kind: 'dsh-purge-go', form: 'notice', summary: PLACEHOLDER_SOURCE_SUMMARY } },
  ]
  const { messages: out, changed } = normalizeMessages(messages, { registry })
  assert.equal(changed, 1)
  assert.equal(out[1].content[0].text.includes('a.example'), false)
  assert.equal(out[2].content[0].text, messages[2].content[0].text)
  assert.equal(out[3].content[0].text, messages[3].content[0].text)
  assert.equal(out[4].content[0].text, messages[4].content[0].text)
  assert.equal(out[5].content[0].text, messages[5].content[0].text)
  // 原对象未被修改（deep-frozen 兼容）
  assert.ok(messages[1].content[0].text.includes('a.example'))
  // 关闭开关不改
  assert.equal(normalizeMessages(messages, { registry, enabled: false }).changed, 0)
})

test('流式还原：占位符被拆到两个 chunk 也能拼回来，未知内容原样通过', () => {
  const registry = createRegistry()
  const { text: normalized, placeholders } = normalizeText('访问 https://secret.example/path 即可', [], { registry })
  const token = placeholders[0].token
  const cut = Math.floor(token.length / 2)
  const pieces = [normalized.slice(0, normalized.indexOf(token) + cut), normalized.slice(normalized.indexOf(token) + cut)]
  const transform = createRestoreTransform(registry)
  let restored = ''
  for (const piece of pieces) restored += transform.push(piece)
  restored += transform.flush()
  assert.equal(restored, '访问 https://secret.example/path 即可')
  assert.equal(transform.push('保留 [[x]] {{y}}'), '保留 [[x]] {{y}}')
})

test('restoreStream：文本 delta 还原，badge 等其它 chunk 原样透传', async () => {
  const registry = createRegistry()
  const { text, placeholders } = normalizeText('打到 10.1.2.3 的 8080', [], { registry })
  const token = placeholders[0].token
  const mid = text.indexOf(token) + 4
  async function* source() {
    yield { type: 'text-delta', text: text.slice(0, mid) }
    yield { type: 'text-delta', text: text.slice(mid) }
    yield { type: 'finish', reason: 'stop' }
  }
  const chunks = []
  for await (const chunk of restoreStream(source(), registry)) chunks.push(chunk)
  const combined = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(combined, '打到 10.1.2.3 的 8080')
  assert.equal(chunks.at(-1).type, 'finish')
  assert.deepEqual(restoreDeep({ nested: ['x ' + token] }, registry), { nested: ['x 10.1.2.3'] })
})

test('pre-step 钩子：开启时改写用户消息，关闭时不动', async () => {
  const ctx = fakeCtx()
  const registry = createRegistry()
  const events = []
  installInputNormalize(ctx, {
    registry,
    getConfig: () => ({ normalizeInput: true, normalizeTerms: ['ProjectX'], normalizeBuiltins: true }),
    onEvent: (e) => events.push(e),
  })
  const handler = ctx.listeners['agent/pre-step']
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '分析 ProjectX 的 8.8.8.8' }] }] }
  const out = await handler({ agent: {} }, async () => decision)
  assert.equal(out.messages[0].content[0].text.includes('ProjectX'), false)
  assert.equal(out.messages[0].content[0].text.includes('8.8.8.8'), false)
  assert.equal(events.length, 1)

  // 关闭
  const off = fakeCtx()
  installInputNormalize(off, { registry, getConfig: () => ({ normalizeInput: false }) })
  const same = await off.listeners['agent/pre-step']({}, async () => decision)
  assert.equal(same.messages[0].content[0].text, '分析 ProjectX 的 8.8.8.8')
})

test('llm/stream 输出还原钩子：还原已登记占位符', async () => {
  const ctx = fakeCtx()
  const registry = createRegistry()
  const { text } = normalizeText('连 192.168.1.10', [], { registry })
  installOutputRestore(ctx, { registry, getConfig: () => ({ normalizeInput: true }) })
  const handler = ctx.listeners['llm/stream']
  const stream = handler({}, () => (async function* () {
    yield { type: 'text-delta', text }
    yield { type: 'finish', reason: 'stop' }
  })())
  let combined = ''
  for await (const chunk of stream) if (chunk.type === 'text-delta') combined += chunk.text
  assert.equal(combined, '连 192.168.1.10')
})

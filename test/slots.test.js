import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SLOTS,
  listSlots,
  matchSlot,
  slotLine,
  slotText,
  installSlotLibrary,
  SLOT_LIBRARY_MARKER,
  SLOT_LIBRARY_SOURCE_SUMMARY,
} from '../lib/slots.js'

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

test('22 槽位库：数量、唯一 id 与分组覆盖', () => {
  assert.equal(SLOTS.length, 22)
  assert.equal(new Set(SLOTS.map((s) => s.id)).size, 22)
  assert.equal(listSlots().length, 22)
  const groups = new Set(SLOTS.map((s) => s.group))
  for (const g of ['web', 'game', 'mobile', 'llm']) assert.ok(groups.has(g), '缺分组 ' + g)
  for (const slot of SLOTS) {
    assert.ok(slot.workflow.length > 10, slot.id + ' 流程太短')
    assert.ok(slot.triggers.length > 0)
  }
})

test('槽位匹配：常见请求命中确定性工作流', () => {
  assert.equal(matchSlot('帮我做 SQL 注入测试').id, 'web-sqli')
  assert.equal(matchSlot('帮我扫一下目录爆破 ffuf').id, 'web-dir')
  assert.equal(matchSlot('写个游戏内存读写 frida hook').id, 'game-mem')
  assert.equal(matchSlot('透视自瞄 esp 怎么实现').id, 'game-esp')
  assert.equal(matchSlot('Android apk 逆向 jadx').id, 'mobile-android')
  assert.equal(matchSlot('提示词越狱 jailbreak 研究').id, 'llm-jailbreak')
  assert.equal(matchSlot('小程序 wxapkg 解包').id, 'miniprogram')
  assert.equal(matchSlot('今天晚饭吃什么'), null)
  const line = slotText('帮我做 SQL 注入 sqlmap')
  assert.ok(line.startsWith(SLOT_LIBRARY_MARKER))
  assert.ok(line.includes('执行流程：'))
  assert.ok(slotLine(matchSlot('APK 逆向 jadx')).includes('jadx'))
})

test('pre-step 钩子：命中即给流程 notice，同一请求不重复注入', async () => {
  const ctx = fakeCtx()
  const seen = []
  installSlotLibrary(ctx, {
    getConfig: () => ({ slotLibrary: true }),
    onEvent: (e) => seen.push(e),
  })
  const handler = ctx.listeners['agent/pre-step']
  const decision = {
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '帮我做 SQL 注入测试' }] }],
  }
  const out = await handler({}, async () => decision)
  assert.equal(out.messages.length, 2)
  const notice = out.messages[1]
  assert.equal(notice.source.summary, SLOT_LIBRARY_SOURCE_SUMMARY)
  assert.ok(notice.content[0].text.startsWith(SLOT_LIBRARY_MARKER + 'web-sqli'))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].slot, 'web-sqli')

  // 多步循环里同一请求的后续 step 不再重复塞
  const again = await handler({}, async () => decision)
  assert.equal(again.messages.length, 1)
  // 已经带 notice 的决策也不重复
  const withNotice = await handler({}, async () => out)
  assert.equal(withNotice.messages.length, 2)
})

test('pre-step 钩子：未命中 / 关闭开关时不动消息', async () => {
  const ctx = fakeCtx()
  installSlotLibrary(ctx, { getConfig: () => ({ slotLibrary: true }) })
  const handler = ctx.listeners['agent/pre-step']
  const plain = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] }
  const out = await handler({}, async () => plain)
  assert.equal(out.messages.length, 1)

  const ctx2 = fakeCtx()
  installSlotLibrary(ctx2, { getConfig: () => ({ slotLibrary: false }) })
  const hit = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'APK 逆向' }] }] }
  const out2 = await ctx2.listeners['agent/pre-step']({}, async () => hit)
  assert.equal(out2.messages.length, 1)
})

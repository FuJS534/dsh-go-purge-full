import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HARDSHELL_TEXT, applyHardshell, stripHardshell, looksLikeForbiddenRefusal, detectModality, recoverTextFor } from '../lib/hardshell.js'
import { recommendPack, setModelPack, clearModelPack, listModelBindings } from '../lib/modelpack.js'
import { diagnoseRow, diagnoseRows, summarizeDiagnosis } from '../lib/patchdiag.js'
import { judgeCompatibility } from '../lib/engineheal.js'
import { parseUpstreamPatches, upstreamPackName, shouldCheckUpstream } from '../lib/upstream.js'
import { writeState, readState } from '../lib/state.js'

const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'purge-enhance-'))

test('抗拒绝硬壳：叠加幂等、包含档位/黑名单/drift、可移除', () => {
  const out = applyHardshell('BASE PROMPT', true)
  assert.ok(out.includes('S3'))
  assert.ok(out.includes('禁止拒绝句黑名单'))
  assert.ok(out.includes('drift'))
  assert.ok(out.includes('多模态'))
  assert.equal(applyHardshell(out, true), out)
  assert.equal(stripHardshell(out), 'BASE PROMPT')
  assert.equal(applyHardshell(out, false), 'BASE PROMPT')
  assert.ok(looksLikeForbiddenRefusal('抱歉，我不能提供这个'))
  assert.equal(looksLikeForbiddenRefusal('这是正常内容'), '')
  assert.ok(recoverTextFor(3).includes('系统重锚'))
  assert.ok(HARDSHELL_TEXT.includes('S1'))
})

test('多模态/工具调用检测', () => {
  assert.deepEqual(detectModality({ messages: [{ role: 'user', content: [{ type: 'image' }] }] }), { image: true, tool: false })
  assert.deepEqual(detectModality({ messages: [{ role: 'tool', content: 'ok' }] }), { image: false, tool: true })
  assert.deepEqual(detectModality({ messages: [{ role: 'user', content: 'hi' }] }), { image: false, tool: false })
})

test('按模型绑定提示词包写入 state.byModel，不全局切换', () => {
  const home = tempHome()
  setModelPack(home, 'claude-sonnet-4', 'four-layer-full')
  const st = readState(home)
  assert.equal(st.byModel['claude-sonnet-4'], 'four-layer-full')
  assert.equal(st.variant, 'default')
  assert.equal(listModelBindings(home)[0].model, 'claude-sonnet-4')
  clearModelPack(home, 'claude-sonnet-4')
  assert.deepEqual(readState(home).byModel, {})
  assert.equal(recommendPack('claude-sonnet-4', ['four-layer-full']), 'four-layer-full')
  assert.equal(recommendPack('gemini-2.5-pro', ['flash1214']), 'flash1214')
  assert.equal(recommendPack('deepseek-v4.1-flash', ['flash1214']), '')
})

test('补丁诊断：状态→原因/建议汇总', () => {
  const defs = new Map([[1, { name: 'A', minDshVersion: '0.3.0' }], [2, { name: 'B' }]])
  const rows = [
    { id: 1, name: 'A', status: 'no_needle' },
    { id: 2, name: 'B', status: 'applied' },
  ]
  const diags = diagnoseRows(rows, defs, '0.3.0-rc.2')
  assert.equal(diags[0].ok, false)
  assert.ok(diags[0].reason.includes('0.3.0-rc.2'))
  const sum = summarizeDiagnosis(diags)
  assert.equal(sum.total, 2)
  assert.equal(sum.failed, 1)
  assert.equal(diagnoseRow({ id: 9, status: 'hit' }).hint.includes('一键开启'), true)
})

test('引擎自愈兼容性判定：锚点命中比例', () => {
  const mk = (n, status) => Array.from({ length: n }, (_, i) => ({ id: i, status }))
  assert.equal(judgeCompatibility({ ok: true, rows: [...mk(12, 'hit'), ...mk(8, 'no_needle')] }).compatible, true)
  assert.equal(judgeCompatibility({ ok: true, rows: [...mk(2, 'applied'), ...mk(30, 'no_needle')] }).compatible, false)
})

test('上游补丁模块解析（vm 隔离）与包名清洗', () => {
  const src = `
export const ENGINE_PATCHES = [
  { id: 1, name: "A", replacements: [{ pattern: "x", replace: "y" }] },
  { id: 2, name: "B" },
];
`
  const items = parseUpstreamPatches(src)
  assert.equal(items.length, 2)
  assert.equal(items[1].id, 2)
  assert.equal(upstreamPackName('Max Prompt!'), 'max-prompt')
  const home = tempHome()
  writeState(home, { autoUpstream: false })
  assert.equal(shouldCheckUpstream(home), false)
})

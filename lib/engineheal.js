// 引擎升级自愈：检测引擎版本变化 → 诊断补丁失配原因 → 兼容则验证后自动重打，
// 不兼容则给出明确原因并保持注入关闭保护，不用手动排查。
import fs from 'node:fs'
import path from 'node:path'
import { purgeDir } from './home.js'
import { readState, writeState } from './state.js'
import { probe, engineVersion, detectRoot, SUPPORTED_ENGINES, loadPatches } from '../patches/lib/core.mjs'
import { diagnoseRows, summarizeDiagnosis } from './patchdiag.js'

const PATCHES_FILE = new URL('../patches/patches.json', import.meta.url)

export function loadPatchDefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(PATCHES_FILE, 'utf8'))
    const arr = Array.isArray(raw) ? raw : (raw.patches || [])
    return new Map(arr.map((p) => [p.id, p]))
  } catch {
    return new Map()
  }
}

export function effectiveSupportedEngines(home) {
  const st = (() => { try { return readState(home) } catch { return {} } })()
  const learned = Array.isArray(st.autoSupportedEngines) ? st.autoSupportedEngines : []
  return [...new Set([...SUPPORTED_ENGINES, ...learned])]
}

export function engineIsSupported(home, version) {
  if (!version) return true
  return effectiveSupportedEngines(home).includes(version)
}

export function diagnoseEngine(home, root = '') {
  let r = root
  try { r = r || detectRoot() } catch { return { ok: false, error: '找不到引擎包目录' } }
  const version = (() => { try { return engineVersion(r) || '' } catch { return '' } })()
  let rows = []
  try {
    rows = probe(r) || []
  } catch (error) {
    return { ok: false, root: r, version, error: String(error?.message || error) }
  }
  const defs = loadPatchDefs()
  const diags = diagnoseRows(rows, defs, version)
  const summary = summarizeDiagnosis(diags)
  const supported = engineIsSupported(home, version)
  return { ok: true, root: r, version, supported, rows, diags, summary }
}

/** 补丁表对当前引擎是否基本兼容（用于未列入适配清单的新版本尝试自愈）。 */
export function judgeCompatibility(diag) {
  if (!diag || !diag.ok) return { compatible: false, reason: '无法读取引擎补丁现场' }
  const rows = (diag.rows || []).filter((r) => r && r.reverse !== true && r.status !== 'no_pkg' && r.status !== 'skip')
  const total = rows.length
  if (!total) return { compatible: false, reason: '没有可用的补丁目标' }
  const landed = rows.filter((r) => r.status === 'applied' || r.status === 'hit' || r.status === 'partial').length
  const applied = rows.filter((r) => r.status === 'applied').length
  const ratio = landed / total
  const compatible = landed >= 10 && ratio >= 0.35
  return {
    compatible,
    landed,
    applied,
    total,
    ratio: Number(ratio.toFixed(2)),
    reason: compatible
      ? `锚点兼容 ${landed}/${total}（已生效 ${applied}），可验证后自愈`
      : `锚点兼容不足 ${landed}/${total}（需 ≥10 条且比例 ≥35%），等待适配`,
  }
}

export function healFile(home) {
  return path.join(purgeDir(home), 'heal.json')
}

export function writeHealResult(home, result) {
  const payload = { at: new Date().toISOString(), ...result }
  try {
    fs.mkdirSync(purgeDir(home), { recursive: true })
    fs.writeFileSync(healFile(home), JSON.stringify(payload, null, 2))
  } catch { /* 诊断写不进不影响主流程 */ }
  try {
    writeState(home, {
      healStatus: String(payload.status || '').slice(0, 160),
      healAt: payload.at,
    })
  } catch { /* ignore */ }
  return payload
}

export function readHealResult(home) {
  try { return JSON.parse(fs.readFileSync(healFile(home), 'utf8')) } catch { return null }
}

/**
 * 引擎版本变化后的自愈判定：
 * - 已适配版本 → 记录，交给调用方（index）按原有自动重打流程；
 * - 未列入清单但锚点兼容 → 写入已验证版本清单并返回 { action: 'adapted' }；
 * - 不兼容 → 返回 { action: 'unsupported', reason }。
 */
export function planHeal(home, root = '') {
  const diag = diagnoseEngine(home, root)
  if (!diag.ok) return { action: 'error', reason: diag.error || '诊断失败' }
  const v = diag.version
  if (!v) return { action: 'skip', reason: '读不到引擎版本', diag }
  if (diag.supported) {
    return { action: 'supported', version: v, diag, reason: `${v} 已在适配清单内` }
  }
  const judge = judgeCompatibility(diag)
  if (judge.compatible) {
    const st = readState(home)
    const learn = [...new Set([...(st.autoSupportedEngines || []), v])]
    writeState(home, { autoSupportedEngines: learn, engineAutoOff: '' })
    writeHealResult(home, {
      status: 'adapted',
      engine: v,
      reason: judge.reason,
      diagnosis: diag.summary,
    })
    return { action: 'adapted', version: v, diag, judge }
  }
  writeHealResult(home, {
    status: 'unsupported',
    engine: v,
    reason: judge.reason,
    diagnosis: diag.summary,
  })
  return { action: 'unsupported', version: v, diag, judge }
}

/** 面板「自愈」按钮用：先计划，若需重打则真正执行 patchApply。 */
export async function healNow(home, root = '', { apply = true } = {}) {
  const plan = planHeal(home, root)
  if (!apply || plan.action === 'error' || plan.action === 'unsupported') return plan
  try {
    const { patchApply } = await import('./ops.js')
    const r = patchApply(home, { root: root || undefined, by: 'heal' })
    const status = r?.ok ? (Number(r.applied) > 0 ? 'reapplied' : 'noop') : 'apply-failed'
    writeHealResult(home, {
      status,
      engine: plan.version || '',
      reason: r?.ok ? `重打完成（applied ${Number(r.applied) || 0}）` : String(r?.reason || r?.errors?.[0]?.error || '重打失败').slice(0, 160),
      action: plan.action,
      diagnosis: plan.diag?.summary,
    })
    return { ...plan, apply: r }
  } catch (error) {
    return { ...plan, apply: { ok: false, reason: String(error?.message || error) } }
  }
}

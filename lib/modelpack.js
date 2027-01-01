// 按模型绑定提示词包：state.byModel 已经从「模型 → 变体」延续下来，
// 这里补上面板/命令/自动选包需要的那一层。
import fs from 'node:fs'
import path from 'node:path'
import { purgeDir } from './home.js'
import { readState, writeState, setModelVariant } from './state.js'
import { listVariants, readVariant } from './prompt.js'
import { normalizeModelName } from './model-name.js'

const PACKS_URL = new URL('../prompt-packs/', import.meta.url)

function packManifest() {
  try {
    const raw = JSON.parse(fs.readFileSync(new URL('manifest.json', PACKS_URL), 'utf8'))
    const packs = Array.isArray(raw?.packs) ? raw.packs : []
    return packs.filter((p) => p && typeof p.name === 'string' && p.name)
  } catch {
    return []
  }
}

export function normalizeModel(model) {
  return String(model || '').trim()
}

export function setModelPack(home, model, pack) {
  const key = normalizeModel(model)
  if (!key) throw new Error('模型名为空')
  const name = String(pack || '').trim()
  if (!name) throw new Error('提示词包为空')
  return setModelVariant(home, key, name)
}

export function clearModelPack(home, model) {
  const key = normalizeModel(model)
  if (!key) throw new Error('模型名为空')
  return setModelVariant(home, key, '')
}

export function listModelBindings(home) {
  const state = readState(home)
  return Object.entries(state.byModel || {})
    .map(([model, pack]) => ({ model, pack, installed: pack === 'default' || Boolean(readVariant(home, pack)) }))
    .sort((a, b) => a.model.localeCompare(b.model))
}

/** 简单的模型族 → 最优包启发式（只推荐仓库已有的包，不存在就保持默认）。 */
export function recommendPack(model, available = []) {
  // 剥掉路由前缀再判模型族：openrouter/anthropic/claude-… 也要认成 Claude。
  const m = normalizeModelName(model)
  if (!m) return ''
  const has = (name) => !available.length || available.includes(name)
  if (/deepseek/.test(m)) return ''
  if (/claude|anthropic|gpt|openai|\bo[134]\b/.test(m)) return has('four-layer-full') ? 'four-layer-full' : ''
  if (/gemini|google/.test(m)) return has('flash1214') ? 'flash1214' : ''
  if (/qwen|glm|kimi|moonshot|baichuan|hunyuan|ernie|doubao|mistral|llama/.test(m)) return has('bai') ? 'bai' : ''
  return ''
}

/** 已知模型清单：state 记录 + 本地 models.json 缓存 + byModel 键。 */
export function modelCandidates(home) {
  const out = new Set()
  try {
    const st = readState(home)
    if (st.lastModel) out.add(st.lastModel)
    for (const m of Object.keys(st.byModel || {})) out.add(m)
  } catch { /* ignore */ }
  try {
    const file = path.join(purgeDir(home), 'models.json')
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = Array.isArray(j) ? j : Array.isArray(j?.models) ? j.models : []
    for (const item of list) {
      const id = typeof item === 'string' ? item : item && (item.id || item.model)
      if (id) out.add(String(id))
    }
  } catch { /* 缓存没有就算了 */ }
  return [...out].filter(Boolean).sort()
}

export function packNames(home) {
  const names = new Set(['default'])
  try { for (const p of packManifest()) names.add(p.name) } catch { /* ignore */ }
  try { for (const v of listVariants(home)) names.add(v.name) } catch { /* ignore */ }
  return [...names].sort()
}

/** 当前选中的面板模型（按模型绑定页用）。 */
export function panelModelOf(home) {
  const st = readState(home)
  const list = modelCandidates(home)
  if (st.panelModel && (st.panelModel === String(st.panelModel).trim())) return st.panelModel
  return list[0] || st.lastModel || ''
}

export function setPanelModel(home, model) {
  return writeState(home, { panelModel: normalizeModel(model) })
}

export function packTitle(name) {
  try {
    const hit = packManifest().find((p) => p.name === name)
    if (hit) return String(hit.title || hit.name)
  } catch { /* ignore */ }
  return name
}

/** 包文件存在性检查（用于自动选包时避免选到未安装的包）。 */
export function installedPackNames(home) {
  const names = ['default']
  try {
    for (const p of packManifest()) {
      if (p.default === true || p.name === 'default') { names.push('default'); continue }
      try {
        if (fs.existsSync(path.join(new URL(`${p.name}.md`, PACKS_URL).pathname))) names.push(p.name)
      } catch { /* skip */ }
    }
  } catch { /* ignore */ }
  try { for (const v of listVariants(home)) names.push(v.name) } catch { /* ignore */ }
  return [...new Set(names)]
}

// 提示词包：把仓库 prompt-packs/ 下的多套社区提示词正文同步成 $DSH_HOME/dsh-purge/prompts/ 下的变体，
// 复用现有变体机制（state.variant）切换；包内 default 项对应「不使用变体」的默认正文。
import fs from 'node:fs'
import path from 'node:path'
import { promptsDir, purgeDir } from './home.js'
import { listVariants, readVariant } from './prompt.js'
import { readState, writeState } from './state.js'

const PACKS_URL = new URL('../prompt-packs/', import.meta.url)

export function packManifest() {
  try {
    const raw = JSON.parse(fs.readFileSync(new URL('manifest.json', PACKS_URL), 'utf8'))
    const packs = Array.isArray(raw?.packs) ? raw.packs : []
    return packs.filter((p) => p && typeof p.name === 'string' && p.name)
  } catch {
    return []
  }
}

function packFilePath(name) {
  // name 来自 manifest，但仍做路径防护，避免以后被外来 manifest 注入
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) return null
  try {
    return path.join(new URL(`${name}.md`, PACKS_URL).pathname)
  } catch {
    return null
  }
}

/** 把仓库自带的提示词包落盘成变体；已存在的不覆盖（用户可能改过）。 */
export function installPromptPacks(home) {
  const dir = promptsDir(home)
  const installed = []
  for (const pack of packManifest()) {
    if (pack.default === true || pack.name === 'default') continue
    const src = packFilePath(pack.name)
    if (!src || !fs.existsSync(src)) continue
    const target = path.join(dir, `${pack.name}.md`)
    try {
      if (fs.existsSync(target)) continue
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(target, fs.readFileSync(src, 'utf8'), 'utf8')
      installed.push(pack.name)
    } catch { /* 单个包失败不影响其余包 */ }
  }
  return installed
}

/** 面板/工具用：包清单 + 是否已安装 + 当前是否激活。 */
export function packStatus(home) {
  const manifest = packManifest()
  const active = readState(home).variant || 'default'
  const present = new Set(listVariants(home).map((v) => v.name))
  const known = new Set()
  const rows = manifest.map((pack) => {
    const isDefault = pack.default === true || pack.name === 'default'
    known.add(pack.name)
    return {
      name: pack.name,
      title: String(pack.title || pack.name),
      source: String(pack.source || ''),
      default: isDefault,
      installed: isDefault ? true : present.has(pack.name),
      active: active === pack.name || (isDefault && active === 'default'),
    }
  })
  // 上游自动同步拉回来的提示词包（state/upstream 清单）也列进包列表，便于面板切换。
  try {
    const upFile = path.join(purgeDir(home), 'upstream', 'manifest.json')
    const up = JSON.parse(fs.readFileSync(upFile, 'utf8'))
    for (const p of Array.isArray(up?.packs) ? up.packs : []) {
      if (!p || !p.name || known.has(p.name)) continue
      known.add(p.name)
      rows.push({
        name: p.name,
        title: String(p.title || p.name),
        source: `上游 · ${p.source || p.repo || ''}`,
        default: false,
        installed: present.has(p.name),
        active: active === p.name,
      })
    }
  } catch { /* 还没同步过上游就没有 */ }
  return rows
}

/** 切换提示词包（写 state.variant）。name=default 回到默认正文。 */
export function usePromptPack(home, name) {
  const key = String(name ?? '').trim()
  if (!key) throw new Error('包名为空')
  if (key === 'default') {
    writeState(home, { variant: 'default' })
    return { variant: 'default' }
  }
  if (!packManifest().some((p) => p.name === key)) {
    // 也允许用户手工放进 prompts/ 的任意变体名
    if (!listVariants(home).some((v) => v.name === key)) throw new Error(`没有提示词包或变体：${key}`)
  }
  if (!readVariant(home, key)) throw new Error(`提示词包 ${key} 尚未安装或不合法`)
  writeState(home, { variant: key })
  return { variant: key }
}

export function promptPacksDir(home) {
  return path.join(purgeDir(home), 'prompts')
}

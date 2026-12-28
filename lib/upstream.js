// 上游社区仓库自动同步（轻量、失败静默）：
// - 检查 kingcharleslzy-ai/dsh-purge / CallMeGuLab/dsh-purge-safe / xyxcdg/dsh-purge-max 的新提交；
// - 有新内容时把可用的提示词包（明文 .md）与补丁模块拉进本地库 $DSH_HOME/dsh-purge/upstream/；
// - 可开关（state.autoUpstream），按节流（默认 6 小时）检查，网络失败不抛错。
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { purgeDir, promptsDir } from './home.js'
import { readState, writeState } from './state.js'
import { normalizeText } from './prompt.js'

export const UPSTREAM_SOURCES = [
  {
    id: 'dsh-purge',
    repo: 'kingcharleslzy-ai/dsh-purge',
    branch: 'master',
    patches: [
      'lib/patches/engine.mjs',
      'lib/patches/prompt.mjs',
      'lib/patches/shared.mjs',
      'lib/patches/stability.mjs',
      'lib/patches/opt-in.mjs',
      'lib/patches/code.mjs',
    ],
    prompts: [],
  },
  {
    id: 'dsh-purge-safe',
    repo: 'CallMeGuLab/dsh-purge-safe',
    branch: 'main',
    patches: [],
    prompts: [],
  },
  {
    id: 'dsh-purge-max',
    repo: 'xyxcdg/dsh-purge-max',
    branch: 'main',
    patches: [],
    prompts: [{ name: 'upstream-max-four-layer', path: 'prompt-inject.md', title: '上游 Max 满血提示词' }],
  },
]

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export function upstreamDir(home) {
  return path.join(purgeDir(home), 'upstream')
}

export function upstreamManifestPath(home) {
  return path.join(upstreamDir(home), 'manifest.json')
}

export function readUpstreamManifest(home) {
  try {
    const j = JSON.parse(fs.readFileSync(upstreamManifestPath(home), 'utf8'))
    return j && typeof j === 'object' ? j : { sources: {}, packs: [], patches: {} }
  } catch {
    return { sources: {}, packs: [], patches: {} }
  }
}

export function shouldCheckUpstream(home, now = Date.now()) {
  const st = (() => { try { return readState(home) } catch { return {} } })()
  if (st.autoUpstream === false) return false
  const last = Date.parse(st.upstreamLastCheck || '')
  if (Number.isFinite(last) && now - last < CHECK_INTERVAL_MS) return false
  return true
}

async function fetchText(url, { timeoutMs = 6000, headers = {} } = {}) {
  const ctrl = new AbortController()
  const t = setTimeout(() => { try { ctrl.abort() } catch { /* ignore */ } }, timeoutMs)
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': 'dsh-go-purge-full', ...headers } })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return await r.text()
  } finally {
    clearTimeout(t)
  }
}

async function fetchJson(url, opts) {
  return JSON.parse(await fetchText(url, opts))
}

/** 在隔离上下文里把上游 `export const X = [...]` 模块解析成纯数据（限时 150ms）。 */
export function parseUpstreamPatches(source) {
  const code = String(source || '')
  if (!code.trim()) return []
  const out = []
  const re = /export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*/g
  let m
  while ((m = re.exec(code))) {
    const start = m.index + m[0].length
    const body = code.slice(start)
    const sandbox = { out: null }
    try {
      // 只求值数组字面量所在的表达式：遇到换行分号/下一个 export 截断
      const end = body.search(/;\s*\n/)
      const expr = end === -1 ? body : body.slice(0, end)
      vm.runInNewContext(`out = (${expr})`, sandbox, { timeout: 150, codeGeneration: { strings: false, wasm: false } })
      if (Array.isArray(sandbox.out)) {
        for (const item of sandbox.out) {
          if (item && typeof item === 'object' && item.id != null) out.push(item)
        }
      }
    } catch { /* 单个模块解析失败不影响其余 */ }
  }
  return out
}

export function upstreamPackName(titleOrName) {
  const s = String(titleOrName || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return s || 'upstream-pack'
}

export function listUpstreamPacks(home) {
  const manifest = readUpstreamManifest(home)
  return Array.isArray(manifest.packs) ? manifest.packs : []
}

/**
 * 执行一次轻量同步（只做网络读取 + 落盘，失败全部吞掉）。
 * @returns {Promise<{ok:boolean, changed:number, packs:string[], patches:number, error?:string}>}
 */
export async function syncUpstream(home, { force = false, fetchImpl } = {}) {
  const fetcher = fetchImpl || fetchText
  const manifest = readUpstreamManifest(home)
  const next = { sources: { ...(manifest.sources || {}) }, packs: [...(manifest.packs || [])], patches: { ...(manifest.patches || {}) } }
  const result = { ok: true, changed: 0, packs: [], patches: 0, error: '' }
  try {
    fs.mkdirSync(upstreamDir(home), { recursive: true })
    fs.mkdirSync(path.join(upstreamDir(home), 'patches'), { recursive: true })
    fs.mkdirSync(promptsDir(home), { recursive: true })
  } catch (error) {
    return { ...result, ok: false, error: String(error?.message || error) }
  }

  for (const src of UPSTREAM_SOURCES) {
    try {
      const apiUrl = `https://api.github.com/repos/${src.repo}/commits/${src.branch}`
      const head = JSON.parse(await fetcher(apiUrl, { timeoutMs: 5000 }))
      const sha = String(head?.sha || '')
      if (!sha) continue
      const prev = next.sources[src.id]?.sha || ''
      const changed = force || sha !== prev
      next.sources[src.id] = { sha, checkedAt: new Date().toISOString(), repo: src.repo, branch: src.branch }
      if (!changed) continue
      result.changed += 1

      for (const prompt of src.prompts) {
        try {
          const url = `https://raw.githubusercontent.com/${src.repo}/${src.branch}/${prompt.path}`
          const text = normalizeText(await fetcher(url, { timeoutMs: 5000 }))
          if (!text) continue
          const name = upstreamPackName(prompt.name || prompt.path)
          const target = path.join(promptsDir(home), `${name}.md`)
          fs.writeFileSync(target, `${text}\n`, 'utf8')
          const entry = { name, title: prompt.title || name, source: `${src.repo} · ${prompt.path}`, repo: src.repo, sha, at: new Date().toISOString() }
          const i = next.packs.findIndex((p) => p && p.name === name)
          if (i >= 0) next.packs[i] = entry
          else next.packs.push(entry)
          result.packs.push(name)
        } catch { /* 单个提示词失败忽略 */ }
      }

      for (const rel of src.patches) {
        try {
          const url = `https://raw.githubusercontent.com/${src.repo}/${src.branch}/${rel}`
          const text = await fetcher(url, { timeoutMs: 6000 })
          if (!text.trim()) continue
          let items = parseUpstreamPatches(text)
          // vm 解析失败（模块 import 了共享常量等）时退回正则，至少把新补丁 id/名字收进本地库。
          if (!items.length) {
            const re = /\bid\s*:\s*(\d+)\s*,\s*name\s*:\s*["']([^"']+)["']/g
            let m
            while ((m = re.exec(text))) items.push({ id: Number(m[1]), name: m[2], staged: true })
          }
          const key = `${src.id}:${rel}`
          const old = next.patches[key]
          const oldCount = Number(old?.count) || 0
          next.patches[key] = {
            repo: src.repo,
            path: rel,
            sha,
            count: items.length,
            ids: items.map((p) => p.id),
            at: new Date().toISOString(),
          }
          if (items.length > oldCount) result.patches += items.length - oldCount
          // 原始模块与解析结果都落本地库（后续可用于人工合入/审阅）
          try {
            const rawFile = path.join(upstreamDir(home), 'patches', `${src.id}-${path.basename(rel, '.mjs')}.mjs`)
            fs.writeFileSync(rawFile, text)
            if (items.length) {
              const file = path.join(upstreamDir(home), 'patches', `${src.id}-${path.basename(rel, '.mjs')}.json`)
              fs.writeFileSync(file, JSON.stringify(items, null, 2))
            }
          } catch { /* 写不进本地库不影响主流程 */ }
        } catch { /* 单个补丁文件失败忽略 */ }
      }
    } catch { /* 单个源失败不影响其它源 */ }
  }

  try {
    fs.writeFileSync(upstreamManifestPath(home), JSON.stringify(next, null, 2))
    const packCount = next.packs.length
    const patchCount = Object.values(next.patches).reduce((n, p) => n + (Number(p?.count) || 0), 0)
    writeState(home, {
      upstreamLastCheck: new Date().toISOString(),
      upstreamLastStatus: `ok · 包 ${packCount} · 补丁 ${patchCount}${result.changed ? ` · 本次更新 ${result.changed} 源` : ''}`,
    })
  } catch (error) {
    result.ok = false
    result.error = String(error?.message || error)
    try { writeState(home, { upstreamLastCheck: new Date().toISOString(), upstreamLastStatus: `失败：${result.error}`.slice(0, 80) }) } catch { /* ignore */ }
  }
  return result
}

/** 非阻塞触发：先看节流与开关，再后台跑（不 await 网络）。 */
export function maybeSyncUpstream(home, { onDone } = {}) {
  try {
    if (!shouldCheckUpstream(home)) return null
    // 先记时间避免多次并发启动
    writeState(home, { upstreamLastCheck: new Date().toISOString(), upstreamLastStatus: '检查中…' })
    return syncUpstream(home)
      .then((r) => { try { onDone?.(r) } catch { /* ignore */ } return r })
      .catch(() => null)
  } catch {
    return null
  }
}

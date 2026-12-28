#!/usr/bin/env node
// 每日自动维护：检测本机 dsh 引擎版本变化 → 自愈适配 → 更新仓库支持版本/CHANGELOG/版本号
// → 同步安装目录 → 提交并推送 FuJS534/dsh-go-purge-full（PAT 从环境或文件读取，不打印）。
//
// 用法：
//   node scripts/github-maintain.mjs [--check] [--force] [--no-push]
// 持久化：挂在 /root/.dsh-go/agents/daily-restart.sh 每日 05:00 重启后执行；
// 也可由 ensure-services.sh 以常驻 loop 启动（见 docs/maintenance.md）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const HOME = process.env.DSH_HOME || (fs.existsSync('/root/.dsh') ? '/root/.dsh' : path.join(os.homedir(), '.dsh'))
const STATE_FILE = path.join(HOME, 'dsh-purge', 'maintain-state.json')
const LOG_FILE = process.env.PURGE_MAINTAIN_LOG || '/root/.dsh-go/agents/purge-maintain.log'
const TOKEN_FILES = [
  process.env.PURGE_GH_TOKEN_FILE,
  '/home/ubuntu/.capy/work/.ghtoken',
  path.join(os.homedir(), '.capy/work/.ghtoken'),
].filter(Boolean)
const REMOTE = 'https://github.com/FuJS534/dsh-go-purge-full.git'

const args = new Set(process.argv.slice(2))
const CHECK_ONLY = args.has('--check')
const FORCE = args.has('--force')
const NO_PUSH = args.has('--no-push')

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`
  try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n') } catch { /* ignore */ }
  console.log(line)
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: REPO, encoding: 'utf8', timeout: opts.timeout || 120000, env: { ...process.env, ...(opts.env || {}) } })
  return { code: r.status ?? 1, out: String(r.stdout || ''), err: String(r.stderr || (r.error?.message || '')) }
}

function redact(text, token) {
  let s = String(text || '')
  if (token) s = s.split(token).join('***')
  return s
}

function readToken() {
  for (const file of TOKEN_FILES) {
    try {
      const t = fs.readFileSync(file, 'utf8').trim()
      if (t) return t
    } catch { /* next */ }
  }
  return String(process.env.GITHUB_TOKEN || process.env.PURGE_GH_TOKEN || '').trim()
}

function readEngineVersion() {
  try {
    const core = path.join(REPO, 'patches', 'lib', 'core.mjs')
    const src = fs.readFileSync(core, 'utf8')
    // 优先直接读引擎包
    const roots = [process.env.DSH_AI_ROOT, '/opt/dsh/node_modules/@deepseek-ai', '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai', path.join(process.env.HOME || '/root', '.npm-global/lib/node_modules/@deepseek-ai')].filter(Boolean)
    for (const root of roots) {
      for (const pkg of ['dsh-base', 'dsh-session', 'dsh-agent-loop']) {
        try {
          const v = JSON.parse(fs.readFileSync(path.join(root, pkg, 'package.json'), 'utf8')).version
          if (v) return String(v)
        } catch { /* next */ }
      }
    }
    const m = /export const SUPPORTED_ENGINES = \[([^\]]*)\]/.exec(src)
    return m ? '' : ''
  } catch { return '' }
}

function supportedList() {
  try {
    const src = fs.readFileSync(path.join(REPO, 'patches', 'lib', 'core.mjs'), 'utf8')
    const m = /export const SUPPORTED_ENGINES = \[([^\]]*)\]/.exec(src)
    if (!m) return []
    return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])
  } catch { return [] }
}

function addSupportedVersion(version) {
  const file = path.join(REPO, 'patches', 'lib', 'core.mjs')
  const src = fs.readFileSync(file, 'utf8')
  const m = /export const SUPPORTED_ENGINES = \[([^\]]*)\]/.exec(src)
  if (!m) return false
  const list = supportedList()
  if (list.includes(version)) return false
  const next = [...list, version]
  const line = `export const SUPPORTED_ENGINES = [${next.map((v) => `'${v}'`).join(', ')}]`
  fs.writeFileSync(file, src.slice(0, m.index) + line + src.slice(m.index + m[0].length))
  return true
}

function bumpPatchVersion() {
  const file = path.join(REPO, 'package.json')
  const pkg = readJson(file)
  if (!pkg || !pkg.version) return ''
  const parts = String(pkg.version).split('.').map((n) => parseInt(n, 10) || 0)
  parts[2] += 1
  const next = parts.join('.')
  pkg.version = next
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
  return next
}

function appendChangelog(version, engineVersion) {
  const file = path.join(REPO, 'CHANGELOG.md')
  try {
    const cur = fs.readFileSync(file, 'utf8')
    const entry = `## v${version} — ${new Date().toISOString().slice(0, 10)}\n\n- 自动维护：适配引擎 ${engineVersion}，补丁锚点自愈验证通过，同步支持版本清单。\n\n`
    fs.writeFileSync(file, entry + cur)
  } catch { /* ignore */ }
}

function syncInstall() {
  try {
    const r = run(process.execPath, [path.join(REPO, 'patches', 'native-sync.mjs'), HOME, REPO], { timeout: 60000 })
    if (r.code !== 0) log(`native-sync failed: ${redact(r.err || r.out, '').slice(0, 200)}`)
  } catch (e) { log(`native-sync error: ${String(e?.message || e).slice(0, 120)}`) }
}

function fetchModelCatalog() {
  try {
    const url = fs.readFileSync('/root/.dsh-app-remote/web.url', 'utf8').trim()
    if (!url) return
    const base = url.replace(/^(https?:\/\/[^/]+).*/, '$1')
    const jar = `/tmp/purge-maintain-cookie-${process.pid}.txt`
    run('curl', ['-sS', '-m', '5', '-c', jar, '-L', '-o', '/dev/null', url])
    const body = JSON.stringify({ type: 'client-request', rpcId: 'maintain', method: 'models/catalog', payload: { args: {} } })
    const res = run('curl', ['-sS', '-m', '8', '-b', jar, '-X', 'POST', `${base}/api/models/catalog`, '-H', 'content-type: application/json', '-d', body])
    try { fs.rmSync(jar, { force: true }) } catch { /* ignore */ }
    const j = JSON.parse(res.out)
    const groups = j?.result?.value?.groups || []
    const models = []
    for (const g of groups) for (const m of g.models || []) if (m?.id) models.push({ id: m.id, name: m.name || m.id, provider: g.id || g.name || '' })
    if (models.length) writeJson(path.join(HOME, 'dsh-purge', 'models.json'), { at: new Date().toISOString(), models })
  } catch { /* 模型目录读取失败不影响维护 */ }
}

function pushCommit(token, message) {
  const git = (argv) => run('git', argv, { timeout: 60000 })
  const status = git(['status', '--porcelain'])
  if (!status.out.trim()) return { pushed: false, reason: '工作区无变更' }
  let r = git(['add', '-A'])
  if (r.code !== 0) return { pushed: false, reason: redact(r.err, token).slice(0, 120) }
  r = git(['commit', '-m', message])
  if (r.code !== 0 && !/nothing to commit/i.test(r.out + r.err)) return { pushed: false, reason: redact(r.out + r.err, token).slice(0, 120) }
  if (NO_PUSH) return { pushed: false, reason: '--no-push' }
  if (!token) return { pushed: false, reason: '无可用 PAT' }
  try {
    const auth = `https://x-access-token:${token}@github.com/FuJS534/dsh-go-purge-full.git`
    const p = run('git', ['push', auth, 'HEAD:main'], { timeout: 120000 })
    return { pushed: p.code === 0, reason: p.code === 0 ? 'ok' : redact(p.err || p.out, token).slice(0, 200) }
  } catch (e) {
    return { pushed: false, reason: redact(String(e?.message || e), token).slice(0, 160) }
  }
}

async function main() {
  const engineVersion = readEngineVersion()
  const prev = readJson(STATE_FILE, { engineVersion: '', lastMaintain: '' })
  log(`maintain start engine=${engineVersion || '?'} prev=${prev.engineVersion || '-'} check=${CHECK_ONLY} force=${FORCE}`)
  if (!engineVersion) { log('无法读取引擎版本，跳过'); return }

  fetchModelCatalog()
  const changed = engineVersion !== prev.engineVersion
  if (!changed && !FORCE && !CHECK_ONLY) {
    log(`引擎版本未变化（${engineVersion}），无需维护`)
    return
  }

  const supported = supportedList()
  let adapted = supported.includes(engineVersion)
  let diagnosis = ''
  if (!adapted) {
    try {
      const mod = await import(path.join(REPO, 'lib', 'engineheal.js'))
      const plan = mod.planHeal(HOME, process.env.DSH_AI_ROOT || '')
      diagnosis = `${plan.action}:${plan.reason || ''}`
      adapted = plan.action === 'adapted' || plan.action === 'supported'
      log(`engineheal plan: ${diagnosis}`)
    } catch (e) {
      diagnosis = `heal-error:${String(e?.message || e).slice(0, 100)}`
      log(diagnosis)
    }
  }

  if (CHECK_ONLY) {
    log(`check only: adapted=${adapted} supported=${supported.join(',')}`)
    return
  }

  let bumped = ''
  if (adapted && !supported.includes(engineVersion)) {
    if (addSupportedVersion(engineVersion)) {
      bumped = bumpPatchVersion()
      appendChangelog(bumped, engineVersion)
      log(`适配成功：写入支持版本 ${engineVersion}，插件版本 ${bumped}`)
    }
  } else if (!adapted) {
    log(`未通过自愈适配（${diagnosis}），不改支持清单`)
  }

  syncInstall()
  writeJson(STATE_FILE, { engineVersion, supported: supportedList(), adapted, diagnosis, lastMaintain: new Date().toISOString() })

  const token = readToken()
  // 只在有实际仓库变更时提交推送（自愈适配/版本号/CHANGELOG 等）。
  const msg = adapted
    ? `chore: auto-maintain for dsh ${engineVersion}${bumped ? ` (v${bumped})` : ''}`
    : `chore: record dsh engine ${engineVersion} maintenance state`
  if (FORCE || bumped) {
    const r = pushCommit(token, msg)
    log(`git push: pushed=${r.pushed} reason=${r.reason}`)
  } else {
    log('无仓库代码改动，不提交')
  }
  log(`maintain done adapted=${adapted} engine=${engineVersion}`)
}

main().catch((e) => { log(`maintain fatal: ${String(e?.message || e).slice(0, 200)}`); process.exitCode = 1 })

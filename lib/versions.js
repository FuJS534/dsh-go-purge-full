// 版本容器：插件实体放 `dsh-go/plugins/dsh-go-purge-full-versions/<版本>/`，
// `dsh-go/plugins/dsh-go-purge-full` 永远是指向 current 的软链。
//
// 为什么：原来每次安装都把同一个目录整份覆盖，装坏了只能重装 App 再 git pull 回来。
// 现在每版各放一份实体，出问题 `sh install.sh --rollback <版本>` 一条命令切回去，
// 多余的老版本按 `--keep N` 自动清（current 永远保留）。
//
// 装完后往插件根写 BUILDINFO.json（版本 / 构建时间 / 安装器 sha256），
// 排障时能一眼看出「这份是谁装的、装的哪个版本」。
//
// 安装器（install.sh）与面板更新（lib/sync.js）都走这里，两边落出来的目录结构必须一样。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const NAME = 'dsh-go-purge-full'
export const VERSIONS_SUFFIX = '-versions'
export const BUILDINFO = 'BUILDINFO.json'
/** 默认保留几个版本（含 current）。 */
export const KEEP_DEFAULT = 3

/**
 * 装到原生目录的文件/目录。install.sh 与面板更新共用这一份清单——
 * 以前两边各写各的（一边带 skills 一边带 scripts），漏掉的那项就在某条安装路径上消失。
 */
export const ITEMS = [
  'LICENSE', 'NOTICE', 'README.md', 'CHANGELOG.md', 'cordis.patch.yml',
  'docs', 'install.sh', 'lib', 'patches', 'prompt-packs', 'skills', 'scripts', 'package.json',
]

export function pluginsDir(home) {
  return path.join(String(home || ''), 'dsh-go', 'plugins')
}

/** current 软链的路径（app 扫的就是这个目录）。 */
export function currentDir(home) {
  return path.join(pluginsDir(home), NAME)
}

export function versionsRoot(home) {
  return path.join(pluginsDir(home), `${NAME}${VERSIONS_SUFFIX}`)
}

function lstat(p) {
  try { return fs.lstatSync(p) } catch { return null }
}

function stamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

/** 读一份插件目录的版本号（package.json 的 version）。 */
export function readVersion(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const v = String((j && j.version) || '').trim()
    return v
  } catch { return '' }
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch { return '' }
}

/** 写 BUILDINFO.json 到插件根。返回写入的内容。 */
export function writeBuildInfo(dir, meta = {}) {
  const installer = String(meta.installer || '')
  let bytes = 0
  try { bytes = installer ? fs.statSync(installer).size : 0 } catch { bytes = 0 }
  const info = {
    name: NAME,
    version: String(meta.version || readVersion(dir) || ''),
    builtAt: String(meta.builtAt || new Date().toISOString()),
    installerSha256: installer ? sha256File(installer) : String(meta.installerSha256 || ''),
    installerBytes: bytes,
    source: String(meta.source || 'install.sh'),
  }
  try {
    fs.writeFileSync(path.join(dir, BUILDINFO), `${JSON.stringify(info, null, 2)}\n`)
  } catch { /* 写不进 BUILDINFO 不该让安装失败 */ }
  return info
}

export function readBuildInfo(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, BUILDINFO), 'utf8'))
    return j && typeof j === 'object' ? j : null
  } catch { return null }
}

/** current 现在指向哪个版本（没有软链、或软链断了返回空串）。 */
export function currentVersionOf(home) {
  const link = currentDir(home)
  try {
    const st = fs.lstatSync(link)
    if (!st.isSymbolicLink()) return readVersion(link)
    const real = fs.realpathSync(link)
    return path.basename(real)
  } catch { return '' }
}

/** 把 current 软链指到某个版本（相对软链：整个 ~/.dsh 搬走也不会断）。 */
export function pointCurrent(home, version) {
  const link = currentDir(home)
  const dest = path.join(versionsRoot(home), version)
  fs.mkdirSync(pluginsDir(home), { recursive: true })
  const st = lstat(link)
  if (st) {
    if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(link)
    else fs.rmSync(link, { recursive: true, force: true })
  }
  fs.symlinkSync(path.join(`${NAME}${VERSIONS_SUFFIX}`, version), link, 'dir')
  return link
}

/**
 * 旧布局迁移：current 如果还是个真目录（老版 install.sh 原地覆盖出来的），
 * 把它整个挪进版本目录，后面再建软链。
 * @returns {string} 迁进去的版本名，没迁移返回空串
 */
export function migrateLegacy(home) {
  const link = currentDir(home)
  const st = lstat(link)
  if (!st || st.isSymbolicLink()) return ''
  const ver = readVersion(link) || `legacy-${stamp()}`
  const root = versionsRoot(home)
  fs.mkdirSync(root, { recursive: true })
  const dest = path.join(root, ver)
  if (fs.existsSync(dest)) fs.rmSync(link, { recursive: true, force: true })
  else fs.renameSync(link, dest)
  return ver
}

/** 列出容器里的所有版本（不列临时目录）。 */
export function listVersions(home) {
  const root = versionsRoot(home)
  let names = []
  try { names = fs.readdirSync(root) } catch { return [] }
  const cur = currentVersionOf(home)
  const out = []
  for (const name of names) {
    if (/\.(tmp|old)(-|$)/.test(name)) continue
    const dir = path.join(root, name)
    let st = null
    try { st = fs.statSync(dir) } catch { st = null }
    if (!st || !st.isDirectory()) continue
    const info = readBuildInfo(dir)
    out.push({
      version: name,
      dir,
      current: name === cur,
      builtAt: (info && info.builtAt) || '',
      mtime: st.mtimeMs,
    })
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

/**
 * 只留最近 keep 个版本（current 永远保护）。返回删掉的版本名。
 * 按目录 mtime 排：同版本重装会刷新 mtime，所以「最近装的」就是最新的。
 */
export function pruneVersions(home, keep = KEEP_DEFAULT) {
  const n = Number.isFinite(keep) ? Math.max(1, Math.trunc(keep)) : KEEP_DEFAULT
  const all = listVersions(home)
  const removed = []
  let kept = 0
  for (const item of all) {
    if (item.current) { kept += 1; continue }
    if (kept < n) { kept += 1; continue }
    try { fs.rmSync(item.dir, { recursive: true, force: true }); removed.push(item.version) } catch { /* 删不掉下次再删 */ }
  }
  return removed
}

/**
 * 从 src 铺一份新的版本目录、写 BUILDINFO、把 current 指过去、清理老版本。
 *
 * @param {string} home DSH_HOME（DSH_ROOT）
 * @param {string} src 插件源码目录（仓库）
 * @param {{keep?:number, source?:string, installer?:string, now?:Date}} [opts]
 */
export function installVersion(home, src, opts = {}) {
  try {
    if (!src || !fs.existsSync(path.join(String(src), 'package.json'))) {
      return { ok: false, error: `这里不像插件仓库目录：${src || '(空)'}` }
    }
    const migrated = migrateLegacy(home)
    const version = readVersion(src) || `dev-${stamp(opts.now instanceof Date ? opts.now : new Date())}`
    const root = versionsRoot(home)
    fs.mkdirSync(root, { recursive: true })
    const dest = path.join(root, version)
    const tmp = `${dest}.tmp-${process.pid}`
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.mkdirSync(tmp, { recursive: true })

    const skipped = []
    let copied = 0
    for (const item of ITEMS) {
      const from = path.join(src, item)
      const to = path.join(tmp, item)
      if (!fs.existsSync(from)) { skipped.push(item); continue }
      try {
        fs.cpSync(from, to, { recursive: true })
        fs.accessSync(to, fs.constants.R_OK)
        copied += 1
      } catch {
        skipped.push(item)
      }
    }
    // package.json 和 lib 少一个，插件就起不来：整批放弃，旧的版本目录一个字节不动。
    if (skipped.includes('package.json') || skipped.includes('lib')) {
      fs.rmSync(tmp, { recursive: true, force: true })
      return { ok: false, error: `这些没拷成：${skipped.join(', ') || '未知'}`, copied, skipped }
    }

    const buildInfo = writeBuildInfo(tmp, {
      version,
      source: opts.source || 'install.sh',
      installer: opts.installer || path.join(src, 'install.sh'),
      builtAt: opts.now instanceof Date ? opts.now.toISOString() : undefined,
    })

    // 同版本重装：先把旧的挪开，再整体换上去（同一文件系统内 rename 是原子的）。
    const old = `${dest}.old-${process.pid}`
    try {
      if (fs.existsSync(dest)) {
        fs.rmSync(old, { recursive: true, force: true })
        fs.renameSync(dest, old)
      }
      fs.renameSync(tmp, dest)
      fs.rmSync(old, { recursive: true, force: true })
    } catch (error) {
      try { if (!fs.existsSync(dest) && fs.existsSync(old)) fs.renameSync(old, dest) } catch { /* 还原不了也没别的办法 */ }
      fs.rmSync(tmp, { recursive: true, force: true })
      return { ok: false, error: `换上新版本失败：${String(error?.message || error).slice(0, 80)}` }
    }

    pointCurrent(home, version)
    const pruned = pruneVersions(home, opts.keep === undefined ? KEEP_DEFAULT : opts.keep)
    return { ok: true, action: 'installed', version, dir: dest, copied, skipped, pruned, migrated, buildInfo }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

/** 切回某个已经装过的版本（只改软链，不重装）。 */
export function rollbackVersion(home, version) {
  const want = String(version || '').trim()
  if (!want) return { ok: false, error: '要指定版本号', versions: listVersions(home).map((v) => v.version) }
  // 版本名直接拼路径，先挡住 ../ 这类越界写法
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(want)) return { ok: false, error: `版本名不合法：${want}`, versions: listVersions(home).map((v) => v.version) }
  const dir = path.join(versionsRoot(home), want)
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    return { ok: false, error: `没有这个版本：${want}`, versions: listVersions(home).map((v) => v.version) }
  }
  try {
    pointCurrent(home, want)
    return { ok: true, action: 'rollback', version: want, dir, buildInfo: readBuildInfo(dir) }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

/** 命令行入口：安装器（install.sh）用这个，和面板更新走同一份逻辑。 */
function runCli(argv) {
  const [cmd, ...rest] = argv
  const flag = (name, fallback) => {
    const i = rest.indexOf(name)
    return i >= 0 && rest[i + 1] !== undefined ? rest[i + 1] : fallback
  }
  const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')))
  const say = (line) => process.stdout.write(`${line}\n`)
  if (cmd === 'install') {
    const [home, src] = positional
    const keep = Number(flag('--keep', KEEP_DEFAULT))
    const r = installVersion(home, src, { keep, source: flag('--source', 'install.sh') })
    if (!r.ok) {
      process.stderr.write(`✖ ${r.error}\n`)
      return 1
    }
    say(`VERSION=${r.version}`)
    say(`VERSION_DIR=${r.dir}`)
    if (r.migrated) say(`MIGRATED=${r.migrated}`)
    if (r.skipped.length) say(`SKIPPED=${r.skipped.join(',')}`)
    if (r.pruned.length) say(`PRUNED=${r.pruned.join(',')}`)
    return 0
  }
  if (cmd === 'rollback') {
    const [home, version] = positional
    const r = rollbackVersion(home, version)
    if (!r.ok) {
      process.stderr.write(`✖ ${r.error}\n`)
      if (r.versions && r.versions.length) process.stderr.write(`  现有版本：${r.versions.join(' ')}\n`)
      return 2
    }
    say(`VERSION=${r.version}`)
    say(`VERSION_DIR=${r.dir}`)
    return 0
  }
  if (cmd === 'list') {
    const [home] = positional
    const all = listVersions(home)
    if (!all.length) { say('（还没有装过任何版本）'); return 0 }
    for (const v of all) say(`${v.current ? '*' : ' '} ${v.version}${v.builtAt ? '  ' + v.builtAt : ''}`)
    return 0
  }
  if (cmd === 'info') {
    const [dir] = positional
    const info = readBuildInfo(dir)
    say(info ? JSON.stringify(info, null, 2) : '（没有 BUILDINFO.json）')
    return info ? 0 : 1
  }
  process.stderr.write('用法：node lib/versions.js install <DSH_HOME> <仓库目录> [--keep N] | rollback <DSH_HOME> <版本> | list <DSH_HOME> | info <版本目录>\n')
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2))
}

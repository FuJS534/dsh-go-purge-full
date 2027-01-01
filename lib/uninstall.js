// 一键卸载：还原补丁 → 关掉注入（正文先备份再删）→ 摘 profile 登记与软链
// → 删原生面板目录与版本容器 → 保留 dsh-purge 里的用户数据。
// `install.sh --uninstall` 与 `/purge uninstall` 都走这里，两边行为只有一份。
// 卸载要幂等：重复跑、本来就没装、没有备份，都不该报错。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHome, purgeDir, injectPath } from './home.js'
import { revert, patchRevert } from './ops.js'
import { detectRoot } from '../patches/lib/core.mjs'
import { currentDir, versionsRoot, NAME } from './versions.js'

function lstat(p) {
  try { return fs.lstatSync(p) } catch { return null }
}

/** 删一个文件/软链/目录，返回是否真的删掉了东西。 */
function removePath(p) {
  if (!lstat(p)) return false
  try {
    fs.rmSync(p, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/** 列出要清的 profile（跳过 .bak 备份目录）。 */
export function listProfiles(home) {
  const base = path.join(home, 'profiles')
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.includes('.bak'))
      .map((e) => e.name)
      .sort((a, b) => (a === 'web' ? -1 : b === 'web' ? 1 : a.localeCompare(b)))
  } catch {
    return []
  }
}

/**
 * 从一个 profile 里摘掉本插件：package.json 的 dependencies + dsh.profile.bundles，
 * 以及 node_modules 下的软链/实体目录。返回每一项是否真的动过。
 */
export function removeProfileRegistration(home, profile) {
  const dir = path.join(home, 'profiles', profile)
  const out = { profile, dep: false, bundle: false, link: false }
  const pkgPath = path.join(dir, 'package.json')
  let j = null
  try { j = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) } catch { j = null }
  if (j && typeof j === 'object') {
    if (j.dependencies && typeof j.dependencies === 'object' && Object.prototype.hasOwnProperty.call(j.dependencies, NAME)) {
      delete j.dependencies[NAME]
      out.dep = true
    }
    const bundles = j.dsh && j.dsh.profile && j.dsh.profile.bundles
    if (Array.isArray(bundles) && bundles.includes(NAME)) {
      j.dsh.profile.bundles = bundles.filter((item) => item !== NAME)
      out.bundle = true
    }
    if (out.dep || out.bundle) {
      try {
        const tmp = `${pkgPath}.tmp-${process.pid}`
        fs.writeFileSync(tmp, `${JSON.stringify(j, null, 2)}\n`)
        fs.renameSync(tmp, pkgPath)
      } catch {
        out.dep = false
        out.bundle = false
      }
    }
  }
  const link = path.join(dir, 'node_modules', NAME)
  if (lstat(link) && removePath(link)) out.link = true
  return out
}

/** 删原生面板目录（current 软链或老布局真目录）与版本容器。 */
export function removeNative(home) {
  const out = { current: false, versions: false }
  if (removePath(currentDir(home))) out.current = true
  if (removePath(versionsRoot(home))) out.versions = true
  return out
}

/** 把 install.sh 加进 ui.json 的「隐藏插件胶囊」那条撤掉，其余隐藏项原样保留。 */
function restoreUi(home) {
  const file = path.join(home, 'dsh-go', 'ui.json')
  let j = null
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return false }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false
  if (!Array.isArray(j.hide) || !j.hide.includes('pluginCapsule')) return false
  j.hide = j.hide.filter((item) => item !== 'pluginCapsule')
  try {
    fs.writeFileSync(file, `${JSON.stringify(j, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

/** 第 1 步：还原引擎里的补丁（用已有备份，自动挑最新可用的一份）。 */
function revertPatches(home, opts = {}) {
  let root = opts.root || ''
  if (!root) {
    try { root = detectRoot() } catch (error) {
      return { status: 'skipped', text: `找不到引擎目录，跳过补丁层（${String((error && error.message) || error)}）` }
    }
  }
  let r = null
  try {
    r = patchRevert(home, { root, by: 'uninstall' })
  } catch (error) {
    return { status: 'warn', text: `补丁层还原出错：${String((error && error.message) || error)}` }
  }
  if (r.ok) {
    const n = Number(r.restored) || 0
    const backup = r.backupDir ? `（备份：${r.backupDir}）` : ''
    return { status: n > 0 ? 'done' : 'skipped', text: n > 0 ? `已还原 ${n} 个引擎文件${backup}` : '引擎里没有需要还原的改动' }
  }
  const err = String((r.errors && r.errors[0] && r.errors[0].error) || r.reason || '未知原因')
  if (/没有可还原的补丁备份/.test(err)) {
    return { status: 'skipped', text: '没有补丁备份可还原（引擎可能本来就是干净的）' }
  }
  return { status: 'warn', text: `补丁层没还原：${err}` }
}

/** 第 2 步：关掉注入；正文先备份到 dsh-purge/backups/，再删掉主文件。 */
function turnOffInjection(home) {
  const result = revert(home)
  const removed = removePath(injectPath(home))
  return { status: result.backup || removed ? 'done' : 'skipped', backup: result.backup, removed }
}

/** 保留的用户数据：dsh-purge 里的东西一个都不删，只列出来给用户看。 */
export function keptData(home) {
  const dir = purgeDir(home)
  let entries = []
  try { entries = fs.readdirSync(dir).sort() } catch { entries = [] }
  return { dir, entries }
}

/**
 * 执行卸载。
 * @param {string} [home] DSH_HOME
 * @param {{profile?: string, root?: string}} [opts] profile 不传 = 清所有 profile
 */
export function uninstall(home = dshHome(), opts = {}) {
  const profiles = opts.profile ? [String(opts.profile)] : listProfiles(home)
  const steps = {
    patches: revertPatches(home, opts),
    injection: turnOffInjection(home),
    profiles: profiles.map((p) => removeProfileRegistration(home, p)),
    native: removeNative(home),
    ui: restoreUi(home),
    kept: keptData(home),
  }

  const lines = []
  // 1 补丁层
  lines.push('▸ 第 1 步 / 5：还原引擎补丁')
  lines.push(`  ${steps.patches.status === 'warn' ? '⚠' : steps.patches.status === 'skipped' ? '·' : '✔'} ${steps.patches.text}`)
  lines.push('')
  // 2 注入层
  lines.push('▸ 第 2 步 / 5：关掉注入并处理正文')
  lines.push('  ✔ 注入已关闭（enabled=false）')
  if (steps.injection.backup) lines.push(`  · 正文备份：${steps.injection.backup}`)
  if (steps.injection.removed) lines.push(`  · 已删除主文件：${injectPath(home)}`)
  else lines.push('  · 没有正文主文件（无需删除）')
  lines.push('')
  // 3 profile 登记
  lines.push('▸ 第 3 步 / 5：摘掉 profile 登记与 node_modules 链接')
  const touched = steps.profiles.filter((p) => p.dep || p.bundle || p.link)
  if (touched.length) {
    for (const p of touched) {
      const what = []
      if (p.dep) what.push('dependencies')
      if (p.bundle) what.push('dsh.profile.bundles')
      if (p.link) what.push('node_modules 链接')
      lines.push(`  ✔ profile「${p.profile}」：已移除 ${what.join(' + ')}`)
    }
  } else {
    lines.push('  · 没有发现 profile 登记（已经卸过了）')
  }
  lines.push('')
  // 4 原生面板目录
  lines.push('▸ 第 4 步 / 5：删原生面板目录与版本容器')
  if (steps.native.current || steps.native.versions) {
    if (steps.native.current) lines.push(`  ✔ 已删 ${currentDir(home)}`)
    if (steps.native.versions) lines.push(`  ✔ 已删 ${versionsRoot(home)}`)
  } else {
    lines.push('  · 原生面板目录不在（已经卸过了）')
  }
  if (steps.ui) lines.push('  ✔ 已把 ui.json 里隐藏「插件」胶囊那条撤掉（其余隐藏项保留）')
  lines.push('')
  // 5 用户数据
  lines.push('▸ 第 5 步 / 5：保留用户数据（不删）')
  lines.push(`  · 用户数据目录：${steps.kept.dir}`)
  if (steps.kept.entries.length) {
    lines.push(`    保留内容：${steps.kept.entries.join('、')}（models.json、正文/补丁备份、config-guard 快照都在这里）`)
  } else {
    lines.push('    目录还不存在或为空，没有需要保留的东西')
  }
  lines.push('')
  lines.push('✔ 卸载完成。仓库目录本身没删（卸载脚本正从它运行），不需要的话自行删除。')
  lines.push('  最后一步：从屏幕最底下往上划调出「最近任务」，把 App 卡片划掉再打开——卸载才生效。')

  return { ok: true, steps, text: lines.join('\n') }
}

function runCli(argv) {
  let home = ''
  let profile = ''
  const rest = argv.slice()
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--profile') { profile = rest[i + 1] || ''; i += 1; continue }
    if (rest[i].startsWith('--')) continue
    if (!home) home = rest[i]
  }
  const r = uninstall(home || dshHome(), { profile })
  process.stdout.write(`${r.text}\n`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2))
}

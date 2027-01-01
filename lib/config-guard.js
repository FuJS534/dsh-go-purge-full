// 配置守护：宿主换模型时会把 profile 的 cordis.patch.yml 整份重写，
// 把 provider / apiKeyEnv / 审批 / 沙箱那些 entry 全吃掉（实测 19 KB → 166 字节）。
//
// 这里做两件事：
//   1) 内容变了就快照（$DSH_HOME/dsh-purge/config-guard/ 下留最近 20 份）；
//   2) 体积暴跌且只剩「模型选择」类 entry 时**合并恢复**：把新文件里的模型条目
//      盖到上一份正常快照上写回，其余 entry 从快照补回。这样既补回被吃掉的配置，
//      又保留用户刚切过去的新模型。
//
// 判据用 key 集合，而不是只看体积：用户自己删几条配置也会让体积变小，
// 那种情况不能覆盖回去——新文件里还留着非模型 entry 就按「用户自己改的」处理，
// 只留快照不动文件。要彻底不想要这套逻辑，`/purge configguard off` 即可。
//
// 全程吞异常：失败最多是「这次没修好」，绝不阻断引擎启动。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { dshHome, purgeDir, readText, writeAtomic, appendDiag } from './home.js'
import { readState } from './state.js'

/** 快照保留份数。 */
export const GUARD_KEEP = 20
/** 体积跌到上一份的多少算「暴跌」。 */
export const GUARD_SHRINK_RATIO = 0.3
/** 怀疑副本最多留几份（每份都不大）。 */
const SUSPECT_KEEP = 5
/** 操作记录最多留几行。 */
const LOG_MAX_LINES = 200

export function guardDir(home = dshHome()) {
  return path.join(purgeDir(home), 'config-guard')
}

function indexFile(home) {
  return path.join(guardDir(home), 'guard.json')
}

function logFile(home) {
  return path.join(guardDir(home), 'guard.log')
}

/**
 * 被守护的 profile patch 文件。不传 profile 时：DSH_PROFILE → profiles/web → 第一个有它的 profile。
 * 找不到也返回 web 的路径——调用方拿 existsSync 判，路径必须稳定（日志里要能看懂）。
 */
export function profilePatchPath(home = dshHome(), profile = '') {
  const base = path.join(home, 'profiles')
  const name = String(profile || process.env.DSH_PROFILE || '').trim()
  if (name) return path.join(base, name, 'cordis.patch.yml')
  const web = path.join(base, 'web', 'cordis.patch.yml')
  if (fs.existsSync(web)) return web
  try {
    for (const dir of fs.readdirSync(base)) {
      const candidate = path.join(base, dir, 'cordis.patch.yml')
      if (fs.existsSync(candidate)) return candidate
    }
  } catch { /* 没有 profiles 目录就按 web 记 */ }
  return web
}

/**
 * 把一份 cordis.patch.yml 拆成「文件头 + 顶层条目」。
 * 顶层条目 = 行首 `- ` 起头的块（块的 key 见 entryKey）。
 * @param {string} text
 * @returns {{head: string, blocks: Array<{key: string, text: string}>}}
 */
export function splitEntries(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const head = []
  const raw = []
  let cur = null
  for (const line of lines) {
    if (/^-\s/.test(line) || line === '-') {
      if (cur) raw.push(cur)
      cur = [line]
    } else if (cur) {
      cur.push(line)
    } else {
      head.push(line)
    }
  }
  if (cur) raw.push(cur)
  const blocks = raw.map((ls) => {
    const block = ls.join('\n')
    return { key: entryKey(block), text: block }
  })
  return { head: head.join('\n'), blocks }
}

/** 条目标识：`- id: xxx` 用 id，其余用 `- xxx:` 动作名，都没有就用内容摘要。 */
export function entryKey(block) {
  const text = String(block || '')
  const id = /^-\s+id:\s*["']?([^\s"'#]+)/m.exec(text)
  if (id) return 'id:' + id[1]
  const op = /^-\s+([A-Za-z][\w-]*):/m.exec(text)
  if (op) return op[1] + '-op'
  return '#' + crypto.createHash('sha1').update(text).digest('hex').slice(0, 8)
}

/** 模型选择类条目（宿主重写时留下的就是这一条）。 */
export function isModelEntry(key) {
  if (typeof key !== 'string' || !key.startsWith('id:')) return false
  const id = key.slice(3)
  return /(?:^|[-_])default-model$/i.test(id) || /(?:^|[-_])model$/i.test(id)
}

/** 文件里的条目 key 列表（去重，保持出现顺序）。 */
export function entryKeys(text) {
  const keys = splitEntries(text).blocks.map((b) => b.key)
  return [...new Set(keys)]
}

function readIndex(home) {
  try {
    const j = JSON.parse(fs.readFileSync(indexFile(home), 'utf8'))
    if (j && typeof j === 'object' && Array.isArray(j.snapshots)) return j
  } catch { /* 没有或坏了都按空索引走 */ }
  return { version: 1, baseline: null, snapshots: [] }
}

function writeIndex(home, index) {
  try {
    writeAtomic(indexFile(home), `${JSON.stringify(index, null, 2)}\n`)
  } catch { /* 写不进索引不影响这次判断 */ }
}

function stamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

function snapshotName(now, size, n = 0) {
  return `${stamp(now)}-${size}B${n ? `-${n}` : ''}.yml`
}

function storeSnapshot(home, index, text, meta) {
  // 同一秒里连改好几次时文件名会撞上（时间戳只到秒），撞了就加序号——否则索引里
  // 一堆记录指向同一份文件，前面的内容就被后面那次覆盖掉了。
  let name = snapshotName(meta.at, meta.size)
  for (let n = 1; fs.existsSync(path.join(guardDir(home), name)); n += 1) name = snapshotName(meta.at, meta.size, n)
  try {
    writeAtomic(path.join(guardDir(home), name), text)
  } catch { /* 落不了盘就只有索引里这条记录，恢复时会退到整份恢复之外的分支 */ }
  index.snapshots.unshift({ name, at: new Date(meta.at).toISOString(), size: meta.size, sha: meta.sha, keys: meta.keys })
  // 只留最近 GUARD_KEEP 份；基线那份永远留着（它是唯一能恢复的凭据）
  while (index.snapshots.length > GUARD_KEEP) {
    const tail = index.snapshots[index.snapshots.length - 1]
    // 基线那份不能删：它是唯一能用来恢复的凭据。轮到了就收手，宁可多留一份。
    if (index.baseline && tail.name === index.baseline.file) break
    index.snapshots.pop()
    try { fs.unlinkSync(path.join(guardDir(home), tail.name)) } catch { /* 已经没了 */ }
  }
  writeIndex(home, index)
  return name
}

/**
 * 把 small 里那几个条目覆盖到 good 上（同名替换、新 key 追加），其余 entry 原样保留。
 * small 没有条目时返回空串——调用方退回整份恢复。
 */
export function mergeEntries(goodText, smallText) {
  const good = splitEntries(goodText)
  const small = splitEntries(smallText)
  if (!small.blocks.length) return ''
  const out = good.blocks.map((b) => b.text)
  for (const block of small.blocks) {
    const at = out.findIndex((t) => entryKey(t) === block.key)
    if (at >= 0) out[at] = block.text
    else out.push(block.text)
  }
  const head = good.head ? (good.head.endsWith('\n') ? good.head : `${good.head}\n`) : ''
  let merged = head + out.join('\n')
  if (!merged.endsWith('\n')) merged += '\n'
  return merged
}

/** 操作记录：一行一条 JSON，超上限按行砍掉前半。 */
export function readGuardLog(home = dshHome(), limit = 0) {
  try {
    const lines = fs.readFileSync(logFile(home), 'utf8').split('\n').filter(Boolean)
    const rows = []
    for (const line of lines) {
      try {
        const j = JSON.parse(line)
        if (j && typeof j === 'object') rows.push(j)
      } catch { /* 半行就跳过 */ }
    }
    return limit > 0 ? rows.slice(-limit) : rows
  } catch {
    return []
  }
}

function appendLog(home, record) {
  try {
    const file = logFile(home)
    let lines = []
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { lines = [] }
    lines.push(JSON.stringify({ at: new Date().toISOString(), ...record }))
    if (lines.length > LOG_MAX_LINES) lines = lines.slice(-LOG_MAX_LINES)
    writeAtomic(file, `${lines.join('\n')}\n`)
  } catch { /* 记录写不进不影响守护本身 */ }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function keepSuspects(home) {
  try {
    const all = fs.readdirSync(guardDir(home))
      .filter((n) => n.startsWith('suspect-'))
      .map((n) => path.join(guardDir(home), n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    for (const old of all.slice(SUSPECT_KEEP)) {
      try { fs.unlinkSync(old) } catch { /* 删不掉下次再删 */ }
    }
  } catch { /* 目录还不存在 */ }
}

/**
 * 启动时跑一次：快照 + 暴跌合并恢复。
 *
 * @param {string} home DSH_HOME
 * @param {{profile?: string, now?: Date}} [opts]
 * @returns {{ok:boolean, action:string, size?:number, after?:number, restored?:string[], kept?:string[], reason?:string}}
 */
export function installConfigGuard(home = dshHome(), opts = {}) {
  try {
    let st = null
    try { st = readState(home) } catch { st = null }
    if (st && st.configGuard === false) return { ok: true, action: 'disabled' }

    const target = profilePatchPath(home, opts.profile)
    if (!fs.existsSync(target)) return { ok: true, action: 'no-profile' }

    const dir = guardDir(home)
    fs.mkdirSync(dir, { recursive: true })
    const index = readIndex(home)
    const raw = fs.readFileSync(target)
    const text = raw.toString('utf8')
    const sha = sha256(raw)
    const size = raw.length
    const keys = entryKeys(text)
    const now = opts.now instanceof Date ? opts.now : new Date()

    // 内容没变：什么都不做（每次启动都会走这里）。
    if (index.baseline && index.baseline.sha === sha) return { ok: true, action: 'unchanged', size }

    const prev = index.baseline
    if (!prev || !prev.file) {
      storeSnapshot(home, index, text, { at: now, size, sha, keys })
      index.baseline = { sha, size, keys, file: index.snapshots[0].name, at: new Date(now).toISOString() }
      writeIndex(home, index)
      return { ok: true, action: 'first-snapshot', size, keys }
    }

    const prevKeys = Array.isArray(prev.keys) ? prev.keys : []
    const prevSet = new Set(prevKeys)
    const newSet = new Set(keys)
    const added = keys.filter((k) => !prevSet.has(k))
    const removed = prevKeys.filter((k) => !newSet.has(k))
    const shrink = prev.size > 0 && size < prev.size * GUARD_SHRINK_RATIO
    const onlyModel = keys.every(isModelEntry)
    const hadNonModel = prevKeys.some((k) => !isModelEntry(k))
    // 暴跌 + 只剩模型条目 + 没引入新 key：宿主整份重写。其它缩水一律按用户自己改的办。
    const collapse = shrink && onlyModel && hadNonModel && added.length === 0

    if (!collapse) {
      const action = shrink ? 'kept-user-edit' : 'snapshot'
      storeSnapshot(home, index, text, { at: now, size, sha, keys })
      index.baseline = { sha, size, keys, file: index.snapshots[0].name, at: new Date(now).toISOString() }
      writeIndex(home, index)
      if (shrink) {
        appendLog(home, { action, size, prevSize: prev.size, kept: keys, dropped: removed, note: '体积变小但还留着非模型条目，按用户自己改的处理' })
      }
      return { ok: true, action, size, prevSize: prev.size }
    }

    const goodText = readText(path.join(dir, prev.file))
    // 先把「可疑的那一份」留个底，万一下面的合并出问题还能人工对照。
    try {
      writeAtomic(path.join(dir, `suspect-${stamp(now)}-${size}B.yml`), text)
      keepSuspects(home)
    } catch { /* 留不了底不影响继续 */ }

    if (!goodText) {
      storeSnapshot(home, index, text, { at: now, size, sha, keys })
      index.baseline = { sha, size, keys, file: index.snapshots[0].name, at: new Date(now).toISOString() }
      writeIndex(home, index)
      appendLog(home, { action: 'truncated-no-snapshot', size, prevSize: prev.size, note: '磁盘上没有上一份快照，没法恢复' })
      return { ok: false, action: 'truncated-no-snapshot', size, prevSize: prev.size }
    }

    const merged = keys.length ? mergeEntries(goodText, text) : goodText
    const finalText = merged || goodText
    const action = merged && keys.length ? 'merged-restore' : 'full-restore'
    writeAtomic(target, finalText)
    const afterBuf = Buffer.from(finalText, 'utf8')
    const afterKeys = entryKeys(finalText)
    storeSnapshot(home, index, finalText, { at: now, size: afterBuf.length, sha: sha256(afterBuf), keys: afterKeys })
    index.baseline = { sha: sha256(afterBuf), size: afterBuf.length, keys: afterKeys, file: index.snapshots[0].name, at: new Date(now).toISOString() }
    writeIndex(home, index)
    const record = {
      action,
      size,
      prevSize: prev.size,
      after: afterBuf.length,
      kept: keys,
      restored: prevKeys.filter((k) => !newSet.has(k)),
      note: action === 'merged-restore' ? '保留新写入的模型条目，其余 entry 从快照补回' : '新文件里没有可用条目，整份恢复上一份快照',
    }
    appendLog(home, record)
    try { appendDiag(home, { stage: 'config-guard', ...record }) } catch { /* 诊断写不进无所谓 */ }
    return { ok: true, ...record }
  } catch (error) {
    return { ok: false, action: 'error', reason: String((error && error.message) || error) }
  }
}

/** 状态摘要（给命令与面板读）。 */
export function guardStatus(home = dshHome(), opts = {}) {
  const index = readIndex(home)
  const target = profilePatchPath(home, opts.profile)
  let st = null
  try { st = readState(home) } catch { st = null }
  return {
    enabled: !(st && st.configGuard === false),
    target,
    exists: fs.existsSync(target),
    snapshots: index.snapshots.length,
    baselineSize: index.baseline ? index.baseline.size : 0,
    baselineAt: index.baseline ? index.baseline.at : '',
    last: readGuardLog(home, 1)[0] || null,
  }
}

/**
 * 手动回滚到最近一份快照（命令 `/purge configguard restore` 或排障时用）。
 * 不走暴跌判断，直接写回——下一步马上要用的那种修复。
 */
export function restoreConfigGuard(home = dshHome(), opts = {}) {
  try {
    const index = readIndex(home)
    const target = profilePatchPath(home, opts.profile)
    const name = (index.baseline && index.baseline.file) || (index.snapshots[0] && index.snapshots[0].name) || ''
    if (!name) return { ok: false, action: 'no-snapshot', reason: '还没有任何快照' }
    const goodText = readText(path.join(guardDir(home), name))
    if (!goodText) return { ok: false, action: 'no-snapshot', reason: '快照文件不见了：' + name }
    if (!fs.existsSync(path.dirname(target))) return { ok: false, action: 'no-profile', reason: '没有这个 profile：' + target }
    writeAtomic(target, goodText)
    const buf = Buffer.from(goodText, 'utf8')
    index.baseline = { sha: sha256(buf), size: buf.length, keys: entryKeys(goodText), file: name, at: new Date().toISOString() }
    writeIndex(home, index)
    appendLog(home, { action: 'manual-restore', after: buf.length, snapshot: name })
    return { ok: true, action: 'manual-restore', size: buf.length, snapshot: name }
  } catch (error) {
    return { ok: false, action: 'error', reason: String((error && error.message) || error) }
  }
}

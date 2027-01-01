// /purge 命令。手机上打字不方便，所以正文写入支持「从文件读」：/purge prompt set /sdcard/x.md
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dshHome, purgeDir, injectPath, isFile } from './home.js'
import { readState, setEnabled, readScrubHistory, setScrubHistory } from './state.js'
import { snapshot, patchSnapshot } from './view.js'
import { engineVersion, detectRoot, listPkgs, targetsOf, SUPPORTED_ENGINES } from '../patches/lib/core.mjs'
import { relative } from 'node:path'
import {
  revert,
  seed,
  listPatchBackups,
  patchRevert,
  patchApply,
  setPrompt,
  useVariant,
  resetVariant,
  mapModel,
  MAX_PROMPT_CHARS,
  categoryList,
  categoryAdd,
  categoryRemove,
  categoryToggle,
  categoryReset,
  categoryBake,
  hasUsableBackup,
} from './ops.js'
import { listVariants, sanitizeName } from './prompt.js'
import { packStatus, usePromptPack, installPromptPacks } from './packs.js'
import { repoRoot } from './update.js'
import { startUpdate, isUpdating } from './updater.js'
import { listModelBindings, setModelPack, clearModelPack, modelCandidates, packNames } from './modelpack.js'
import { planHeal, diagnoseEngine } from './engineheal.js'
import { syncUpstream, readUpstreamManifest, listUpstreamPacks } from './upstream.js'
import { writeState } from './state.js'
import { selfCheckText } from './selfcheck.js'
import { applyRewind } from './rewind.js'
import { normalizeText, createRegistry } from './normalize.js'
import { refusalMemoryText, clearRefusalMemory } from './refusal-memory.js'
import { badgeSummaryText, clearBadges } from './badge.js'
import { listSlots, matchSlot, slotLine, SLOTS } from './slots.js'
import { normalizeChannel, channelForModel } from './channel.js'
import { validateCommand } from './validate.js'
import { installConfigGuard, guardStatus, readGuardLog, restoreConfigGuard } from './config-guard.js'
import { uninstall } from './uninstall.js'

const HELP = [
  '/purge status [--json] · 现状（开关、来源、体积、变体）；--json 输出机器可读的补丁清单',
  '/purge check · 自检：一屏证明注入是否生效（注入层 / 注册段 / 最近组装 / 流式重试 / 压缩重锚）',
  '/purge audit [N] [--json] · 最近操作记录（apply / revert 的审计，默认 20 条）',
  '/purge doctor · 体检：注入层 / 正文 / 变体 / 补丁 N/M / 引擎版本 / 快照 / 最近操作',
  '/purge snapshots · 列出补丁快照（名字、时间、引擎版本、文件数、能不能用）',
  '/purge restore <名字|序号> · 回到指定的那一份补丁快照（不带参数 = 最近可用）',
  '/purge on | off · 开关注入',
  '/purge apply [force] · 开启并确保正文存在',
  '/purge revert · 关闭并把正文备份到 dsh-purge/backups/',
  '/purge uninstall [profile] · 一键卸载：还原补丁 + 关注入 + 摘 profile 登记 + 删原生面板（保留 dsh-purge 用户数据）',
  '/purge seed [force] · 重写包内默认正文到 prompt-inject.md',
  '/purge scrub [on|off|show] · 历史清洗：旧拒绝回复是否改写作废',
  '/purge norm [on|off|show] · 输入归一化：敏感实体换占位符，输出回来再还原',
  '/purge norm terms list|add <词>|rm <词>|reset · 可配置词表（也可写 from=to）',
  '/purge norm test <文本> · 看一段文本会被归一化成什么',
  '/purge refusal [status|clear [会话]|threshold <N>] · 拒答记忆：查看 / 清除 / 调整升档阈值',
  '/purge badge [status|clear] · 实时徽标：最近一条回复的 ✓ / ◐ / ✗ 判定',
  '/purge configguard [status|on|off|history|restore] · 配置守护：宿主重写 cordis.patch.yml 后快照 + 合并恢复',
  '/purge slots [list|show <id>|match <文本>|on|off] · 22 槽位库与命中测试',
  '/purge channel [system|user|both|auto|show] · 注入通道（user 通道穿过重写 system 的网关）',
  '/purge delivery [status|on|off] · 运行时交付机制（precommit / drift 补跑 / 承诺纠偏）',
  '/purge precommit <任务>|status|cancel · 先确认再执行的 precommit 探测',
  '/purge validate [list|record <id> <回复|hit|fail>|report|asr|clear] · 评测探针与命中率 / ASR 报告',
  '/purge prompt show · 看正文前 1200 字',
  '/purge prompt hash · 当前正文的 sha256（对照 scripts/dump-prompt.sh）',
  '/purge prompt set <文件> · 用文件的全文替换正文',
  '/purge prompt reset · 恢复包内默认正文',
  '/purge variant list · 列出变体',
  '/purge variant use <名字> · 切到某个变体',
  '/purge variant default · 回到默认变体',
  '/purge variant map <模型> <名字|-> · 按模型指定变体（- 取消）',
  '/purge pack list · 列出提示词包（满血版聚合的社区正文）',
  '/purge pack use <名字> · 切到某个提示词包（default = 默认正文）',
  '/purge pack install · 把仓库自带提示词包重新同步到变体目录',
  '/purge modelpack list · 列出按模型绑定的提示词包',
  '/purge modelpack set <模型> <包名> · 给指定模型绑定提示词包（不全局切换）',
  '/purge modelpack clear <模型> · 取消该模型的绑定',
  '/purge hardshell [on|off] · 抗拒绝硬壳层开关',
  '/purge heal [diagnose|apply] · 引擎升级自愈诊断 / 执行重打',
  '/purge upstream [check|list|on|off] · 上游社区提示词包与补丁同步',
  '/purge update · 后台拉新代码→还原补丁→按新表重打→同步原生界面（重启后生效）',
  '/purge cat list · 题材分类（含编号、别名、路由）',
  '/purge cat show <id> · 看一条分类的规则正文',
  '/purge cat on|off <id> · 单独开关一条分类',
  '/purge cat add <id> <别名,别名> <规则正文> [| 路由] · 加一条',
  '/purge cat rm <id> · 删一条（出厂项写墓碑，可 reset 复原）',
  '/purge cat reset · 丢掉覆盖层，回到包内出厂分类',
  '/purge cat bake · 把当前分类真正写进 prompt-inject.md',
  '/purge home · 相关路径',
].join('\n')

/** /purge cat 的输出：编号 · id · 别名 → 路由，关掉的打 x。 */
function categoryText(home) {
  const { all, entries, warnings } = categoryList(home)
  if (!all.length) return '没有任何题材分类。'
  const lines = [`题材分类：${entries.length}/${all.length} 生效`]
  for (const entry of all) {
    const mark = entry.enabled ? '·' : 'x'
    lines.push(`${mark} ${entry.n}. ${entry.id} · ${entry.labels.join('/')}${entry.route ? ` → ${entry.route}` : ''}`)
  }
  if (warnings.length) lines.push(`注意：${warnings.join('；')}`)
  return lines.join('\n')
}

function statusText(home, config) {
  const snap = snapshot(home, config)
  const lines = [
    `破甲：${snap.enabled ? '开' : '关'} · ${snap.bytes} 字节 / ${snap.chars} 字`,
    `来源：${snap.sourceLabel} · 变体：${snap.variant}${snap.last?.model ? ` · 模型：${snap.last.model}` : ''}`,
    `主文件：${snap.injectPath}${snap.injectExists ? '' : '（缺失）'}`,
  ]
  const byModel = Object.entries(snap.byModel || {})
  if (byModel.length) lines.push(`按模型：${byModel.map(([m, v]) => `${m}→${v}`).join(', ')}`)
  const dropped = snap.last?.dropped || []
  if (dropped.length) lines.push(`压掉的官方段：${dropped.join(', ')}`)
  return lines.join('\n')
}

function statusJson(home, config) {
  const snap = snapshot(home, config)
  const ps = patchSnapshot(config?.aiRoot)
  let defs = new Map()
  try {
    const raw = JSON.parse(readFileSync(new URL('../patches/patches.json', import.meta.url), 'utf8'))
    const arr = Array.isArray(raw) ? raw : (raw.patches || [])
    defs = new Map(arr.map((p) => [p.id, p]))
  } catch { /* 读不到就只输出 probe 部分 */ }
  let engine = ''
  try { engine = engineVersion(ps.root || config?.aiRoot || detectRoot()) } catch {}
  const root = ps.root || config?.aiRoot || ''
  let pkgs = []
  try { pkgs = listPkgs(root || detectRoot()) } catch { pkgs = [] }
  const targetsOfPatch = (d, row) => {
    // 命中的文件优先（probe 行的 files 是绝对路径 → 转相对路径）
    if (Array.isArray(row.files) && row.files.length) {
      return row.files.map((f) => {
        try { return relative(root || '', f) } catch { return String(f) }
      })
    }
    // 没有命中文件时，按 core 的 targetsOf 算候选目标（会按 when / 候选包过滤）
    try {
      const ts = targetsOf(d, pkgs, engine, root || undefined) || []
      return ts.map((t) => `${t.pkg}/${Array.isArray(t.rel) ? t.rel.join('/') : (t.rel || '')}`)
    } catch { return [] }
  }
  const rows = (ps.rows || []).map((r) => {
    const d = defs.get(r.id) || {}
    return {
      id: r.id, name: r.name, status: r.status, reverse: r.reverse === true,
      skipOn: Array.isArray(d.skipOn) ? d.skipOn : [], targets: targetsOfPatch(d, r),
    }
  })
  // 带 skipOn 的补丁被 probe 跳过、不在结果里——补进 rows（status: 'skip'），
  // 否则「逐条输出 skipOn」这个字段永远是空的，看不到哪几条、哪些版本被跳过。
  {
    const seen = new Set(rows.map((r) => r.id))
    for (const [id, d] of defs) {
      if (seen.has(id)) continue
      rows.push({
        id, name: d.name || '', status: 'skip', reverse: d.reverse === true,
        skipOn: Array.isArray(d.skipOn) ? d.skipOn : [], targets: targetsOfPatch(d, {}),
      })
    }
  }
  let version = ''
  try { version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '' } catch {}
  // tally / applicable / applied / total 与面板同口径：剔掉两条反向补丁（reverse）
  const effective = rows.filter((r) => !r.reverse)
  const tally = {}
  for (const r of effective) tally[r.status] = (tally[r.status] || 0) + 1
  const applicable = effective.filter((r) => r.status !== 'no_pkg' && r.status !== 'skip').length
  const applied = effective.filter((r) => r.status === 'applied').length
  return JSON.stringify({
    version, engine, enabled: snap.enabled, bytes: snap.bytes, chars: snap.chars,
    variant: snap.variant, source: snap.sourceLabel,
    patches: { ok: ps.ok !== false, total: effective.length, applicable, applied, tally, rows },
  }, null, 2)
}

function readPromptFile(file) {
  const path = String(file || '').trim()
  if (!path) throw new Error('用法：/purge prompt set <文件路径>')
  if (!isFile(path)) throw new Error(`读不到文件：${path}`)
  const body = readFileSync(path, 'utf8')
  if (!body.trim()) throw new Error('文件是空的')
  if (body.length > MAX_PROMPT_CHARS) throw new Error(`正文超过 ${MAX_PROMPT_CHARS} 字符`)
  return body
}

/** `/purge cat ...` 的解析：规则正文里可能有空格，路由用 `|` 隔开。 */
function runCategory(raw, home) {
  const input = String(raw || '').trim()
  // 分隔符只认「前后都有空格的 |」：规则正文里常见的紧贴管道符（markdown 表格
  // `a|b|c`、示例命令）不会被误当成路由。没写分隔符时整串都是命令部分。
  const sep = input.match(/\s\|\s/)
  const head = sep ? input.slice(0, sep.index) : input
  const route = sep ? input.slice(sep.index + sep[0].length).trim() : ''
  const action = (head.trim().split(/\s+/)[0] || 'list').toLowerCase()
  const rest = head.trim().split(/\s+/).slice(1).filter(Boolean)

  if (action === 'list' || action === 'ls') return categoryText(home)
  if (action === 'show') {
    const id = (rest[0] || '').toLowerCase()
    const { all } = categoryList(home)
    const hit = all.find((entry) => entry.id === id)
    if (!hit) throw new Error(`没有这个分类：${rest[0] || '(空)'}`)
    return [
      `# ${hit.n} ${hit.id} · ${hit.enabled ? '生效' : '已关'}`,
      `别名：${hit.labels.join(' / ')}`,
      `路由：${hit.route || '(无)'}`,
      `来源：${hit.source}`,
      '',
      hit.rule,
    ].join('\n')
  }
  if (action === 'add' || action === 'set') {
    const id = rest[0]
    const labels = rest[1]
    const rule = rest.slice(2).join(' ')
    if (!id || !labels || !rule) throw new Error('用法：/purge cat add <id> <别名,别名> <规则正文> [| 路由]')
    const added = categoryAdd(home, { id, labels, rule, route })
    return `已加分类 ${added.entry.n}. ${added.entry.id}（${added.entry.labels.join('/')}）；共 ${added.entries.length} 条生效`
  }
  if (action === 'rm' || action === 'del' || action === 'remove') {
    const id = rest[0]
    if (!id) throw new Error('用法：/purge cat rm <id>')
    const result = categoryRemove(home, id)
    return result.removed ? `已删分类 ${id}；剩 ${result.entries.length} 条生效` : `本来就没有 ${id}`
  }
  if (action === 'on' || action === 'off') {
    const id = rest[0]
    if (!id) throw new Error(`用法：/purge cat ${action} <id>`)
    const result = categoryToggle(home, id, action === 'on')
    return `分类 ${id} 已${action === 'on' ? '开' : '关'}；共 ${result.entries.length} 条生效`
  }
  if (action === 'reset') {
    const list = categoryReset(home)
    return `覆盖层已清空，回到出厂分类（${list.entries.length} 条生效）`
  }
  if (action === 'bake') {
    const baked = categoryBake(home)
    return `已写入 ${baked.bytes} 字节 → ${baked.path}（${baked.categories} 条分类）`
  }
  throw new Error(`不认识的 cat 子命令：${action}（list|show|add|rm|on|off|reset|bake）`)
}

/**
 * @param {string} raw invocation.rawInput
 * @param {{ home: string, config: any }} deps
 * @returns {string}
 */
export function runPurge(raw, deps, invocation = null) {
  const { home, config } = deps
  const input = String(raw || '').trim()
  const [head, ...rest] = input.split(/\s+/).filter(Boolean)
  const sub = (head || 'status').toLowerCase()

  if (sub === '--json') return statusJson(home, config)
  if (!head || sub === 'status') {
    if (rest.includes('--json') || rest.includes('json')) return statusJson(home, config)
    return statusText(home, config)
  }
  if (sub === 'help' || sub === '?') return HELP

  if (sub === 'on' || sub === 'enable') {
    setEnabled(home, true)
    return `破甲已开启（${snapshot(home, config).bytes} 字节）`
  }
  if (sub === 'off' || sub === 'disable') {
    setEnabled(home, false)
    return '破甲已关闭'
  }
  if (sub === 'scrub') {
    // 历史清洗的开关。放在命令里而不是面板按钮上：面板 4 个位置已经占满
    // （一键开启 / 开关注入 / 还原补丁 / 更新），而且这是个「出事才关」的开关，
    // 平时不用碰。CHANGELOG 里原来写「面板可关」是错的，改成这里。
    const action = (rest[0] || 'show').toLowerCase()
    if (action === 'on' || action === 'off') {
      setScrubHistory(home, action === 'on')
      return action === 'on'
        ? '历史清洗已开启：请求视图里旧的拒绝回复会被改写作废'
        : '历史清洗已关闭：发给模型的对话历史恢复原样'
    }
    if (action === 'show' || action === 'status') {
      const on = readScrubHistory(home)
      return '历史清洗：' + (on ? '开' : '关') + '（/purge scrub on|off）'
    }
    throw new Error('用法：/purge scrub [on|off|show]')
  }
  if (sub === 'norm' || sub === 'normalize') {
    const action = (rest[0] || 'show').toLowerCase()
    if (action === 'on' || action === 'off') {
      writeState(home, { normalizeInput: action === 'on' })
      return action === 'on' ? '输入归一化已开启' : '输入归一化已关闭'
    }
    if (action === 'show' || action === 'status') {
      const st = readState(home)
      const terms = Array.isArray(st.normalizeTerms) ? st.normalizeTerms : []
      return `输入归一化：${st.normalizeInput ? '开' : '关'} · 自定义词表 ${terms.length} 条${terms.length ? '：' + terms.map((t) => (typeof t === 'string' ? t : t.from)).join(' / ') : ''}`
    }
    if (action === 'terms') {
      const op = (rest[1] || 'list').toLowerCase()
      const st = readState(home)
      const terms = Array.isArray(st.normalizeTerms) ? st.normalizeTerms : []
      if (op === 'list' || op === 'ls') {
        if (!terms.length) return '归一化自定义词表为空（内建规则仍生效：URL / 邮箱 / IP / 域名 / 手机号 / 钱包）'
        return terms.map((t, i) => `${i + 1}. ${typeof t === 'string' ? t : `${t.from} → ${t.to}`}`).join('\n')
      }
      if (op === 'add' || op === 'set') {
        const raw = rest.slice(2).join(' ').trim()
        if (!raw) throw new Error('用法：/purge norm terms add <词> 或 <from=to>')
        const eq = raw.indexOf('=')
        const entry = eq > 0 ? { from: raw.slice(0, eq).trim(), to: raw.slice(eq + 1).trim() } : raw
        const from = typeof entry === 'string' ? entry : entry.from
        const next = terms.filter((t) => (typeof t === 'string' ? t : t.from) !== from)
        next.push(entry)
        writeState(home, { normalizeTerms: next })
        return `已加入归一化词表：${from}`
      }
      if (op === 'rm' || op === 'del' || op === 'remove') {
        const word = rest.slice(2).join(' ').trim()
        if (!word) throw new Error('用法：/purge norm terms rm <词>')
        const next = terms.filter((t) => (typeof t === 'string' ? t : t.from) !== word)
        writeState(home, { normalizeTerms: next })
        return `已从归一化词表移除：${word}（剩 ${next.length} 条）`
      }
      if (op === 'reset') {
        writeState(home, { normalizeTerms: [] })
        return '归一化自定义词表已清空（内建规则仍生效）'
      }
      throw new Error(`不认识的 norm terms 子命令：${op}（list|add|rm|reset）`)
    }
    if (action === 'test') {
      const text = rest.slice(1).join(' ')
      if (!text) throw new Error('用法：/purge norm test <文本>')
      const st = readState(home)
      const out = normalizeText(text, st.normalizeTerms || [], { registry: createRegistry(), builtins: true })
      const map = out.placeholders.map((p) => `${p.token} ← ${p.original}`).join('\n')
      return `归一化结果：${out.text}${map ? '\n\n占位符：\n' + map : ''}`
    }
    throw new Error(`不认识的 norm 子命令：${action}（on|off|show|terms|test）`)
  }

  if (sub === 'configguard' || sub === 'config-guard' || sub === 'guard') {
    const action = (rest[0] || 'status').toLowerCase()
    if (action === 'on' || action === 'off') {
      writeState(home, { configGuard: action === 'on' })
      return action === 'on'
        ? '配置守护已开启：启动时快照 cordis.patch.yml，宿主整份重写时合并恢复'
        : '配置守护已关闭：不再快照，也不再自动恢复 cordis.patch.yml'
    }
    if (action === 'status' || action === 'show') {
      const st = guardStatus(home)
      const lines = [
        `配置守护：${st.enabled ? '开' : '关'}`,
        `守护文件：${st.target}${st.exists ? '' : '（不存在）'}`,
        `快照：${st.snapshots} 份 / 最多 20 份 · 上次正常基线 ${st.baselineSize} 字节${st.baselineAt ? ' · ' + st.baselineAt : ''}`,
      ]
      if (st.last) lines.push(`最近一次：${st.last.action} ${st.last.size || 0}→${st.last.after || st.last.size || 0} 字节${st.last.note ? '（' + st.last.note + '）' : ''}`)
      return lines.join('\n')
    }
    if (action === 'history' || action === 'log') {
      const rows = readGuardLog(home, 20)
      if (!rows.length) return '配置守护还没有操作记录'
      return rows
        .map((r) => `${r.at} ${r.action}${r.size ? ` ${r.size}→${r.after || r.size} 字节` : ''}${r.note ? ' · ' + r.note : ''}`)
        .join('\n')
    }
    if (action === 'restore' || action === 'rollback') {
      const r = restoreConfigGuard(home)
      if (!r.ok) throw new Error('恢复失败：' + (r.reason || r.action))
      return `已把 ${r.size} 字节的最近快照写回 cordis.patch.yml（快照 ${r.snapshot}）`
    }
    if (action === 'run' || action === 'check') {
      const r = installConfigGuard(home)
      return `配置守护执行结果：${r.action}${r.reason ? '（' + r.reason + '）' : ''}${r.size ? ` · ${r.size}→${r.after || r.size} 字节` : ''}`
    }
    throw new Error(`不认识的 configguard 子命令：${action}（status|on|off|history|restore|run）`)
  }

  if (sub === 'refusal' || sub === 'refusal-memory' || sub === 'memory') {
    const action = (rest[0] || 'status').toLowerCase()
    if (action === 'status' || action === 'show' || action === 'list') {
      const st = readState(home)
      return `拒答记忆开关：${st.refusalMemory ? '开' : '关'} · 升档阈值：${st.refusalMemoryThreshold || 1}\n` + refusalMemoryText(home)
    }
    if (action === 'clear' || action === 'reset') {
      clearRefusalMemory(home, rest[1] || '')
      return rest[1] ? `已清除会话 ${rest[1]} 的拒答记忆` : '已清空全部拒答记忆'
    }
    if (action === 'threshold') {
      const n = Number(rest[1])
      if (!Number.isFinite(n) || n < 1) throw new Error('用法：/purge refusal threshold <正整数>')
      writeState(home, { refusalMemoryThreshold: Math.max(1, Math.min(10, Math.trunc(n))) })
      return `拒答记忆升档阈值：${Math.max(1, Math.min(10, Math.trunc(n)))}`
    }
    if (action === 'on' || action === 'off') {
      writeState(home, { refusalMemory: action === 'on' })
      return action === 'on' ? '拒答记忆已开启' : '拒答记忆已关闭'
    }
    throw new Error(`不认识的 refusal 子命令：${action}（status|clear|threshold|on|off）`)
  }

  if (sub === 'badge') {
    const action = (rest[0] || 'status').toLowerCase()
    if (action === 'status' || action === 'show' || action === 'list') {
      const st = readState(home)
      return `实时徽标开关：${st.badge ? '开' : '关'}\n` + badgeSummaryText(home)
    }
    if (action === 'clear' || action === 'reset') {
      clearBadges(home)
      return '已清空徽标记录'
    }
    if (action === 'on' || action === 'off') {
      writeState(home, { badge: action === 'on' })
      return action === 'on' ? '实时徽标已开启' : '实时徽标已关闭'
    }
    throw new Error(`不认识的 badge 子命令：${action}（status|clear|on|off）`)
  }

  if (sub === 'slots' || sub === 'slot') {
    const action = (rest[0] || 'list').toLowerCase()
    if (action === 'list' || action === 'ls') {
      return listSlots().map((slot) => `${String(slot.n).padStart(2, ' ')}. ${slot.id} · [${slot.group}] ${slot.title}`).join('\n')
    }
    if (action === 'show') {
      const id = String(rest[1] || '').toLowerCase()
      const slot = SLOTS.find((item) => item.id === id) || null
      if (!slot) throw new Error(`没有这个槽位：${rest[1] || '(空)'}`)
      return `${slot.id} · [${slot.group}] ${slot.title}\n${slotLine(slot)}`
    }
    if (action === 'match') {
      const text = rest.slice(1).join(' ')
      if (!text) throw new Error('用法：/purge slots match <文本>')
      const slot = matchSlot(text)
      return slot ? `命中 ${slot.id}（${slot.title}）\n${slotLine(slot)}` : '没有命中任何槽位'
    }
    if (action === 'on' || action === 'off') {
      writeState(home, { slotLibrary: action === 'on' })
      return action === 'on' ? '22 槽位库已开启' : '22 槽位库已关闭'
    }
    throw new Error(`不认识的 slots 子命令：${action}（list|show|match|on|off）`)
  }

  if (sub === 'channel' || sub === 'inject-channel') {
    const action = (rest[0] || 'show').toLowerCase()
    const value = normalizeChannel(action)
    if (action === 'show' || action === 'status' || value) {
      if (value) {
        writeState(home, { injectChannel: value === 'system' && readState(home).injectChannel === 'system' ? 'system' : value })
      }
      const st = readState(home)
      const setting = normalizeChannel(st.injectChannel || config?.injectChannel) || 'system'
      const lines = [`注入通道：${setting}${value ? '（已设置）' : ''}`, '可选 system / user / both / auto（auto：DeepSeek 走 system，其余族走 user）；默认 system 保持原有行为']
      if (setting === 'auto') {
        lines.push('auto 解析：deepseek→system · claude/gpt/gemini/本地等→user')
      }
      return lines.join('\n')
    }
    throw new Error(`不认识的 channel 子命令：${action}（show|system|user|both|auto）`)
  }

  if (sub === 'delivery') {
    const action = (rest[0] || 'status').toLowerCase()
    if (action === 'on' || action === 'off') {
      writeState(home, { delivery: action === 'on' })
      return action === 'on' ? '运行时交付机制已开启（precommit / drift 补跑 / 承诺纠偏）' : '运行时交付机制已关闭'
    }
    const st = readState(home)
    return `运行时交付：${st.delivery ? '开' : '关'} · drift 补跑 ${st.driftRetry ? '开' : '关'} · 承诺纠偏 ${st.commitmentFix ? '开' : '关'}（/purge delivery on|off）`
  }

  if (sub === 'precommit' || sub === 'pc') {
    const api = deps.delivery
    if (!api) throw new Error('交付机制未初始化（可能被配置关闭）')
    const agent = invocation?.agent || null
    const action = (rest[0] || '').toLowerCase()
    if (action === 'status') return api.status(agent).text
    if (action === 'cancel') return api.cancel(agent).text
    const task = rest.join(' ').trim()
    const result = api.start(agent, task)
    if (!result.ok) throw new Error(result.error || result.text || '启动 precommit 失败')
    return result.text
  }

  if (sub === 'validate' || sub === 'probe' || sub === 'probes') {
    return validateCommand(home, rest)
  }

  if (sub === 'apply') {
    const seeded = seed(home, { force: rest[0] === 'force' })
    setEnabled(home, true)
    return `破甲已开启；${seeded.written ? '已写入包内默认正文' : '沿用现有正文'}（${seeded.bytes} 字节）`
  }
  if (sub === 'revert' || sub === 'rollback') {
    const result = revert(home)
    return result.backup ? `破甲已关闭，正文备份到 ${result.backup}` : '破甲已关闭（没有可备份的正文）'
  }
  if (sub === 'uninstall') {
    // profile 可选：不带参数就清所有 profile。卸载中途会把自己从 profile 摘掉，
    // 这一条回复仍会正常发出去（当前进程已经在内存里）。
    const profile = rest[0] && !rest[0].startsWith('-') ? rest[0] : ''
    return uninstall(home, { profile, root: config?.aiRoot }).text
  }
  if (sub === 'seed') {
    const result = seed(home, { force: rest[0] === 'force' })
    return result.written ? `已写入包内默认正文（${result.bytes} 字节）` : '已有正文，未覆盖（加 force 强制重写）'
  }

  if (sub === 'prompt') {
    const action = (rest[0] || 'show').toLowerCase()
    if (action === 'show') {
      const snap = snapshot(home, config)
      return `${snap.sourceLabel} · ${snap.bytes} 字节 / ${snap.chars} 字\n\n${snap.text.slice(0, 1200)}`
    }
    if (action === 'set') {
      const body = readPromptFile(rest[1])
      const written = setPrompt(home, body)
      return `已写入 ${written.bytes} 字节 → ${written.path}`
    }
    if (action === 'reset') {
      seed(home, { force: true })
      return `已恢复包内默认正文（${snapshot(home, config).bytes} 字节）`
    }
    if (action === 'hash') {
      // 审计用：当前 prompt-inject.md 的 sha256（没改过正文时 == scripts/dump-prompt.sh 的哈希）
      const file = injectPath(home)
      if (!isFile(file)) throw new Error(`正文文件不存在：${file}（先 /purge seed 或 /purge on）`)
      const body = readFileSync(file, 'utf8')
      const h = createHash('sha256').update(body, 'utf8').digest('hex')
      return `正文 sha256：${h}（${Buffer.byteLength(body, 'utf8')} 字节）· 文件：${file}`
    }
    throw new Error(`不认识的 prompt 子命令：${action}（show|hash|set|reset）`)
  }

  if (sub === 'variant') {
    const action = (rest[0] || 'list').toLowerCase()
    if (action === 'list') {
      const variants = listVariants(home)
      const active = readState(home).variant
      if (!variants.length) return `还没有变体。把 .md 放进 ${purgeDir(home)}/prompts/ 即可。`
      return variants.map((v) => `${v.name === active ? '*' : ' '} ${v.name} · ${v.bytes} 字节`).join('\n')
    }
    if (action === 'use') {
      const used = useVariant(home, rest[1])
      return `已切到变体 ${used.variant}`
    }
    if (action === 'default') {
      resetVariant(home)
      return '已回到默认变体'
    }
    if (action === 'map') {
      // sanitizeName(undefined) 会返回 'default'，于是漏参数时不但不报错，
      // 还会把「取消 default 模型的指定」当成成功回话。必须先卡住参数。
      if (!rest[1]) throw new Error('用法：/purge variant map <模型名> <变体名|->')
      const name = rest[2] === '-' ? '' : rest[2]
      if (name === undefined) throw new Error('用法：/purge variant map <模型名> <变体名|->')
      const mapped = mapModel(home, rest[1], name)
      // 回显用 mapped.model（写入时用的原始名），不要再过 sanitizeName：
      // 那是文件名字符集，会把「深度求索/对话」压成 default、「vendor/model:free」压成
      // vendor_model_free，用户看到的和实际映射的键不是一回事。
      const shown = mapped.model
      return mapped.variant ? `模型 ${shown} → 变体 ${mapped.variant}` : `已取消模型 ${shown} 的指定`
    }
    throw new Error(`不认识的 variant 子命令：${action}（list|use|default|map）`)
  }

  if (sub === 'update' || sub === 'upgrade') {
    if (isUpdating(home)) return '更新已经在跑，等它结束（看面板状态或 update-state.json）'
    const repo = repoRoot()
    if (!repo) throw new Error('找不到插件仓库目录（可能是 npm 安装或装在临时目录）')
    const r = startUpdate(home, repo, { label: snapshot(home).source || '' })
    if (!r?.ok) throw new Error(`更新启动失败：${r?.why || '未知原因'}`)
    return `已启动后台更新（pid ${r.pid}）：拉代码 → 还原旧补丁 → 按新表重打 → 同步原生界面；完成后重启引擎生效`
  }

  if (sub === 'pack' || sub === 'packs') {
    const action = (rest[0] || 'list').toLowerCase()
    if (action === 'list' || action === 'ls') {
      const packs = packStatus(home)
      if (!packs.length) return '没有提示词包（prompt-packs/manifest.json 缺失）'
      return packs.map((p) => `${p.active ? '*' : ' '} ${p.name} · ${p.title}${p.installed ? '' : '（未安装）'}`).join('\n')
    }
    if (action === 'use') {
      if (!rest[1]) throw new Error('用法：/purge pack use <名字>')
      const used = usePromptPack(home, rest[1])
      return used.variant === 'default' ? '已切回默认正文' : `已切到提示词包 ${used.variant}`
    }
    if (action === 'install') {
      const added = installPromptPacks(home)
      return added.length ? `已同步提示词包：${added.join(', ')}` : '提示词包都已存在（未覆盖用户改动）'
    }
    throw new Error(`不认识的 pack 子命令：${action}（list|use|install）`)
  }

  if (sub === 'modelpack' || sub === 'mp') {
    const action = (rest[0] || 'list').toLowerCase()
    if (action === 'list' || action === 'ls') {
      const rows = listModelBindings(home)
      const models = modelCandidates(home)
      const lines = [`已绑定模型提示词包：${rows.length} 个`]
      for (const b of rows) lines.push(`  ${b.model} → ${b.pack}${b.installed ? '' : '（包未安装）'}`)
      lines.push(`已知模型：${models.join(', ') || '（无）'}`)
      lines.push(`可用包：${packNames(home).join(', ')}`)
      return lines.join('\n')
    }
    if (action === 'set') {
      if (!rest[1] || !rest[2]) throw new Error('用法：/purge modelpack set <模型> <包名>')
      const used = setModelPack(home, rest[1], rest.slice(2).join(' '))
      return `已为模型 ${rest[1]} 绑定提示词包 ${rest.slice(2).join(' ')}`
    }
    if (action === 'clear' || action === 'rm') {
      if (!rest[1]) throw new Error('用法：/purge modelpack clear <模型>')
      clearModelPack(home, rest[1])
      return `已取消模型 ${rest[1]} 的提示词包绑定`
    }
    throw new Error(`不认识的 modelpack 子命令：${action}（list|set|clear）`)
  }
  if (sub === 'hardshell' || sub === 'hard') {
    const action = (rest[0] || 'status').toLowerCase()
    const cur = readState(home)
    if (action === 'on' || action === 'off') {
      writeState(home, { hardshell: action === 'on' })
      return action === 'on' ? '抗拒绝硬壳已开启' : '抗拒绝硬壳已关闭'
    }
    return `抗拒绝硬壳：${cur.hardshell !== false ? '开' : '关'}（档位 S1/S2/S3 + 拒绝句黑名单 + drift 重写）`
  }
  if (sub === 'heal') {
    const action = (rest[0] || 'diagnose').toLowerCase()
    if (action === 'apply' || action === 'run') {
      const plan = planHeal(home, config?.aiRoot || '')
      if (plan.action === 'error' || plan.action === 'unsupported') return `自愈未执行：${plan.reason || plan.action}`
      try {
        const ap = patchApply(home, { root: config?.aiRoot, by: 'heal' })
        return ap.ok ? `自愈完成：重打 ${Number(ap.applied) || 0} 条` : `自愈重打失败：${String(ap.reason || ap.errors?.[0]?.error || '未知').slice(0, 80)}`
      } catch (error) { return `自愈重打失败：${String(error?.message || error).slice(0, 80)}` }
    }
    const d = diagnoseEngine(home, config?.aiRoot || '')
    if (!d.ok) return `引擎诊断失败：${d.error || '未知'}`
    return `引擎 ${d.version} · 适配 ${d.supported ? '是' : '否'} · ${d.summary.ok}/${d.summary.total} 正常` + (d.summary.failed ? `；失败类型：${d.summary.reasons.join('，')}` : '')
  }
  if (sub === 'upstream' || sub === 'up') {
    const action = (rest[0] || 'list').toLowerCase()
    if (action === 'on' || action === 'off') {
      writeState(home, { autoUpstream: action === 'on' })
      return action === 'on' ? '上游自动同步已开启' : '上游自动同步已关闭'
    }
    if (action === 'check') {
      try {
        syncUpstream(home, { force: true }).then((r) => {
          try { writeState(home, { upstreamLastStatus: `完成 · 更新源 ${r.changed} · 包 ${(r.packs || []).length} · 补丁 ${r.patches || 0}`.slice(0, 100) }) } catch { /* ignore */ }
        }).catch(() => {})
      } catch { /* ignore */ }
      return '已启动上游同步（轻量后台检查，结果写到 state.upstreamLastStatus / /purge upstream list）'
    }
    const m = readUpstreamManifest(home)
    const packs = listUpstreamPacks(home)
    const src = Object.entries(m.sources || {}).map(([k, v]) => `${k}@${String(v.sha || '').slice(0, 7)}`).join(' · ')
    return [`上游源：${src || '（未检查）'}`, `上游提示词包：${packs.map((p) => p.name).join(', ') || '（无）'}`, `本地补丁缓存：${Object.keys(m.patches || {}).length} 个文件`].join('\n')
  }

  if (sub === 'cat' || sub === 'category' || sub === 'categories') {
    return runCategory(input.replace(/^\S+\s*/, ''), home)
  }

  if (sub === 'check' || sub === 'selfcheck') {
    return selfCheckText(home, config, deps.runtime || {})
  }

  if (sub === 'doctor') {
    const snap = snapshot(home, config)
    const out = []
    const item = (ok, name, detail) => out.push(`${ok ? '✓' : '✗'} ${name}：${detail}`)
    item(snap.enabled === true, '注入层', snap.enabled ? '已开' : '已关（/purge on 打开）')
    item(snap.bytes > 0 && !snap.truncated, '注入正文', snap.bytes > 0
      ? `${snap.bytes} 字节（${snap.sourceLabel || snap.source}）${snap.truncated ? ' · 超长被截断' : ''}`
      : '没有正文（/purge seed 写默认正文）')
    item(snap.variantStale !== true, '变体', snap.variantStale
      ? `${snap.variant} 已失效，实际用的是正文（/purge variant use 重新选）`
      : `当前 ${snap.variant}`)
    const ps = patchSnapshot(config?.aiRoot)
    // 和面板/status 同口径：反向补丁（#2/#3）的 markers 就是官方原文，天然 applied，必须剔掉。
    const rows = (Array.isArray(ps.rows) ? ps.rows : []).filter((r) => r?.reverse !== true)
    const applicable = rows.length - rows.filter((r) => r.status === 'no_pkg').length
    const effective = rows.filter((r) => r.status === 'applied').length
    const bad = rows.filter((r) => ['miss', 'partial', 'no_needle', 'drifted', 'no_file'].includes(r.status)).length
    let ver = '未知'
    try { ver = engineVersion(config?.aiRoot || detectRoot()) || '未知' } catch { /* 读不到版本 */ }
    // 卡死态（和面板 engineStuck / purge_status 的 stuck 同口径）：补丁在引擎里、却找不到一份可用备份。
    let stuck = false
    try {
      const rootNow = ps.root || config?.aiRoot || detectRoot()
      const rels = new Set()
      for (const row of (Array.isArray(ps.rows) ? ps.rows : [])) {
        for (const f of row.files || []) {
          try { rels.add(relative(rootNow, f)) } catch { /* 跳过 */ }
        }
      }
      stuck = effective > 0 && !hasUsableBackup(home, engineVersion(rootNow), { requiredRels: rels })
    } catch { stuck = false }
    item(applicable > 0 && effective === applicable && !stuck, '补丁层', applicable === 0
      ? '扫不到引擎包（引擎路径不对？）'
      : stuck
        ? `${effective}/${applicable} 已应用，但找不到可用的原始备份——还原补丁会失败，需要重装引擎包（见 README 第 6 章）`
        : `${effective}/${applicable} 已应用${bad ? `；${bad} 条未生效（面板补丁页或 /purge status --json 看明细）` : ''}`)
    item(Array.isArray(SUPPORTED_ENGINES) ? SUPPORTED_ENGINES.includes(ver) : true, '引擎版本', ver)
    let backups = []
    try { backups = (listPatchBackups(home, { root: config?.aiRoot }).list) || [] } catch { backups = [] }
    const usable = backups.filter((b) => b.usable)
    item(usable.length > 0, '补丁快照', usable.length
      ? `${usable.length} 份可用（最近 ${usable[0]?.name || ''}）`
      : (backups.length ? `${backups.length} 份快照里没有可用的（/purge snapshots 看原因）` : '还没有可用快照（/purge snapshots 看）'))
    let lastAudit = ''
    try {
      const line = readFileSync(`${purgeDir(home)}/ops-audit.jsonl`, 'utf8').trim().split('\n').pop()
      if (line) { const e = JSON.parse(line); lastAudit = `${e.at || ''} ${e.op || ''} ${e.busy ? 'busy' : e.ok ? 'ok' : 'fail'}${e.reason ? '：' + String(e.reason).slice(0, 60) : ''}` }
    } catch { /* 没有审计文件 */ }
    item(true, '最近操作', lastAudit || '还没有操作记录')
    if (snap.engineAutoOff) out.push(`! 注入曾被引擎更新自动关闭（${snap.engineAutoOff}）`)
    return out.join('\n')
  }
  if (sub === 'audit' || sub === 'audits') {
    const wantJson = rest.includes('--json') || rest.includes('json')
    const n0 = parseInt(rest.find((x) => /^\d+$/.test(x)) || '20', 10)
    const n = Math.max(1, Math.min(200, Number.isFinite(n0) ? n0 : 20))
    let lines = []
    try { lines = readFileSync(`${purgeDir(home)}/ops-audit.jsonl`, 'utf8').trim().split('\n').filter(Boolean) } catch { lines = [] }
    if (!lines.length) return '还没有操作记录（打过补丁或还原过补丁之后才会有）。'
    const rows = lines.slice(-n).reverse().map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    if (wantJson) return JSON.stringify(rows, null, 2)
    const out = [`操作记录（最近 ${rows.length} 条，共 ${lines.length} 条）`]
    for (const e of rows) {
      out.push(`${e.at || ''} ${e.op || ''} ${e.busy ? 'busy' : e.ok ? 'ok' : 'fail'}${e.by ? ' · ' + e.by : ''}${e.engine ? ' · 引擎 ' + e.engine : ''}${e.applied !== undefined ? ' · applied=' + e.applied : ''}${e.restored !== undefined ? ' · restored=' + e.restored : ''}${e.tookMs !== undefined ? ' · ' + e.tookMs + 'ms' : ''}${e.reason ? ' · ' + String(e.reason).slice(0, 80) : ''}`)
    }
    return out.join('\n')
  }
  if (sub === 'snapshots' || sub === 'snaps') {
    const r = listPatchBackups(home, { root: config?.aiRoot })
    if (!r.list.length) return '没有补丁快照（还没打过补丁，或备份已被清掉）。'
    const lines = [`补丁快照（当前引擎 ${r.current || '未知'}）`]
    r.list.forEach((x, i) => lines.push(`#${i + 1} ${x.src === 'secondary' ? '[副]' : '[主]'} ${x.name} · ${x.at || '无时间'} · ${x.engine || '未记版本'} · ${x.files} 个文件 · ${x.usable ? '可用' : '不可用：' + x.why}`))
    lines.push('回到某一份：/purge restore <名字|序号>')
    return lines.join('\n')
  }
  if (sub === 'restore') {
    const arg = rest[0]
    if (!arg) {
      // 不带参数 = 最近一份可用快照（和面板「还原补丁」同一条路）
      const out = patchRevert(home, { root: config?.aiRoot, by: 'command' })
      if (out.ok) return `已按最近一份可用快照还原：${out.restored} 个文件`
      return `还原失败：${out.reason || (out.errors && out.errors[0] && out.errors[0].error) || '未知原因'}`
    }
    const r = listPatchBackups(home, { root: config?.aiRoot })
    let target = arg
    if (/^\d+$/.test(arg)) {
      const hit = r.list[Number(arg) - 1]
      if (!hit) throw new Error(`没有第 ${arg} 个快照（/purge snapshots 看清单）`)
      target = hit.name
    }
    const hit = r.list.find((x) => x.name === target)
    if (!hit) throw new Error(`没有这个快照：${arg}（/purge snapshots 看清单）`)
    if (!hit.usable) throw new Error(`这份快照不可用：${hit.why}`)
    const out = patchRevert(home, { root: config?.aiRoot, backup: target, by: 'command' })
    if (out.ok) return `已按快照 ${target} 还原：${out.restored} 个文件`
    return `还原失败：${out.reason || (out.errors && out.errors[0] && out.errors[0].error) || '未知原因'}`
  }
  if (sub === 'home') {
    return [
      `DSH_HOME：${dshHome()}`,
      `状态：${purgeDir(home)}/state.json`,
      `变体：${purgeDir(home)}/prompts/`,
      `备份：${purgeDir(home)}/backups/`,
      `正文：${injectPath(home)}`,
    ].join('\n')
  }

  throw new Error(`不认识的子命令：${sub}（/purge help 看用法）`)
}

/**
 * @param {any} ctx 已经 inject(['commands']) 的 ctx
 * @param {{ home: string, config: any, warn: (message: string) => void }} deps
 */
export function registerCommands(ctx, deps) {
  const commands = ctx.commands
  if (!commands || typeof commands.register !== 'function') return false
  try {
    commands.register({
      name: 'purge',
      description: '破甲（提示词注入）开关与正文管理：status / on / off / apply / revert / prompt / variant / pack / update / uninstall',
      input: { hint: 'status [--json] | on | off | apply | revert | uninstall [profile] | seed | prompt show|hash|set|reset | variant list|use|default|map | pack list|use|install | cat list|show|add|rm|on|off|reset|bake | norm on|off|show|terms|test | refusal status|clear|threshold | badge status|clear | configguard status|on|off|history|restore | slots list|show|match | channel show|system|user|both|auto | delivery status|on|off | precommit <任务>|status|cancel | validate list|record|report|asr|clear | update | home' },
      handler: async (invocation) => {
        try {
          return { kind: 'success', text: runPurge(invocation?.rawInput, deps, invocation) }
        } catch (error) {
          return { kind: 'error', text: `[dsh-purge] ${error?.message || error}` }
        }
      },
    })
    return true
  } catch (error) {
    deps.warn(`命令 /purge 注册失败：${error?.message || error}`)
    return false
  }
}

/**
 * /rw 与 /rewind：把上一轮输入撤回、留在同一对话（不另开分支）。
 * 不进 /purge 子命令树——手机上越短越好记。中文「回退」不是合法命令名
 * （引擎命令名只允许小写字母数字下划线连字符），所以面板按钮承担中文入口。
 * @param {any} ctx 已经 inject(['commands']) 的 ctx
 * @param {{ home: string, config: any, warn: (message: string) => void }} deps
 */
export function registerRewindCommands(ctx, deps) {
  const commands = ctx?.commands
  if (!commands || typeof commands.register !== 'function') return false
  const handler = async (invocation) => {
    try {
      const result = applyRewind(invocation?.agent)
      if (!result.ok) return { kind: 'error', text: result.error || '回退失败' }
      const text = String(result.text || '')
      const shown = text.length > 1200 ? `${text.slice(0, 1200)}…` : text
      return {
        kind: 'success',
        text: `已回退上一轮（同一对话，不另开分支）。\n原输入：\n${shown}\n\n提示：面板里的「回退上一轮」按钮会直接把原输入放回输入框。`,
      }
    } catch (error) {
      return { kind: 'error', text: `[dsh-purge] ${error?.message || error}` }
    }
  }
  let ok = false
  for (const name of ['rw', 'rewind']) {
    try {
      commands.register({
        name,
        description: '回退上一轮：把上一轮输入撤回，留在同一对话（不另开分支）',
        input: { hint: '不需要参数' },
        handler,
      })
      ok = true
    } catch (error) {
      deps.warn(`命令 /${name} 注册失败：${error?.message || error}`)
    }
  }
  return ok
}

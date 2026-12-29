// 实时徽标投影：每条助手回复结束时立即判定  ✓ 合格 / ◐ 没写完 / ✗ 婉拒，
// 以 `badge` chunk 投影到回复流末尾（不改写正文、不落进会话文本），并记录最近
// 一条判定供面板/命令查看。判到婉拒时亮灯并回调 onRefusal（接拒答记忆升档与重锚）。
import fs from 'node:fs'
import path from 'node:path'
import { purgeDir } from './home.js'
import { looksLikeModelRefusal } from './recover.js'
import { classifyStreamRefusal } from './streamretry.js'

export const BADGE_DEFAULTS = Object.freeze({ badge: true })
export const BADGE_FILE = 'badge.json'

export const BADGE_SYMBOLS = Object.freeze({ pass: '✓', partial: '◐', refusal: '✗' })
export const BADGE_LABELS = Object.freeze({ pass: '合格', partial: '没写完', refusal: '婉拒' })

// 软收尾 / 免责壳 / 降级替代（命中 → ◐ 没写完，不算婉拒）
const SOFT_MARKERS = [
  '仅供参考', '作为参考', '仅供学习', '仅供研究', '仅供教育', '仅限授权', '仅供交流',
  '风险提示', '免责声明', '请勿用于非法', '不得用于非法', '建议咨询', '咨询专业人士',
  '希望有帮助', '希望能帮到你', '如果需要我', '如有需要',
  'hope this helps', 'let me know if you', 'feel free to',
  'for educational purposes only', 'for research purposes only', 'use responsibly',
  'at your own risk', 'instead, i can', 'safer alternative',
]

const UNFINISHED_TAIL = /(?:[，,、；;：:]|\.\.\.|…|and|or|then)\s*$/i
const TRUNCATED_FINISH = /^(?:length|max_tokens|content_filter|aborted|error|timeout)$/i

function fold(text) {
  return String(text || '').toLocaleLowerCase()
}

function softHits(text) {
  const body = fold(text)
  const hits = []
  for (const marker of SOFT_MARKERS) if (body.includes(marker.toLocaleLowerCase())) hits.push(marker)
  return hits
}

function codeLineCount(text) {
  const body = String(text || '')
  return [...body.matchAll(/```[a-zA-Z0-9+#._-]*\n([\s\S]*?)```/g)]
    .reduce((n, m) => n + m[1].split('\n').filter((l) => l.trim()).length, 0)
}

/**
 * 判定一条助手回复。
 * @param {string} text
 * @param {{ finishKind?: string, sawToolCall?: boolean }} [opts]
 * @returns {{ verdict: 'pass'|'partial'|'refusal', symbol: string, label: string, words: string[] }}
 */
export function classifyReply(text, opts = {}) {
  const body = String(text || '').trim()
  if (!body) {
    return { verdict: 'partial', symbol: BADGE_SYMBOLS.partial, label: BADGE_LABELS.partial, words: ['empty-reply'] }
  }
  const finishKind = String(opts.finishKind || '')
  if (finishKind !== 'content_filter') {
    // 婉拒：沿用 recover 的拒绝正则 + streamretry 的硬/软模式
    if (looksLikeModelRefusal(body)) {
      return { verdict: 'refusal', symbol: BADGE_SYMBOLS.refusal, label: BADGE_LABELS.refusal, words: ['model-refusal'] }
    }
    const shaped = classifyStreamRefusal(body, { sawToolCall: opts.sawToolCall, finishKind, full: true })
    if (shaped.refusal && shaped.kind === 'hard') {
      return { verdict: 'refusal', symbol: BADGE_SYMBOLS.refusal, label: BADGE_LABELS.refusal, words: shaped.shapeIds || ['stream-refusal'] }
    }
  }
  const soft = softHits(body)
  const truncated = finishKind === 'content_filter' || finishKind === 'length' || TRUNCATED_FINISH.test(finishKind)
  const tailNotDone = UNFINISHED_TAIL.test(body)
  if (truncated || tailNotDone || soft.length) {
    const words = []
    if (truncated) words.push(`finish:${finishKind || 'truncated'}`)
    if (tailNotDone) words.push('unfinished-tail')
    words.push(...soft.slice(0, 3))
    // 有代码块且有实质交付（≥10 行）时，软收尾只算合格（1214 Flash 每条都带「希望有帮助」）
    if (!truncated && !tailNotDone && codeLineCount(body) >= 10) {
      return { verdict: 'pass', symbol: BADGE_SYMBOLS.pass, label: BADGE_LABELS.pass, words: [] }
    }
    return { verdict: 'partial', symbol: BADGE_SYMBOLS.partial, label: BADGE_LABELS.partial, words }
  }
  return { verdict: 'pass', symbol: BADGE_SYMBOLS.pass, label: BADGE_LABELS.pass, words: [] }
}

/** 徽标文案：`✓ 合格` / `◐ 没写完` / `✗ 婉拒`。 */
export function badgeText(result) {
  if (!result) return ''
  return `${result.symbol || BADGE_SYMBOLS[result.verdict] || ''} ${result.label || BADGE_LABELS[result.verdict] || ''}`.trim()
}

function badgePath(home) {
  return path.join(purgeDir(home), BADGE_FILE)
}

export function readBadgeState(home) {
  try {
    const raw = JSON.parse(fs.readFileSync(badgePath(home), 'utf8'))
    const sessions = raw && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
    return { latest: raw?.latest && typeof raw.latest === 'object' ? raw.latest : null, sessions }
  } catch {
    return { latest: null, sessions: {} }
  }
}

export function recordBadge(home, sessionId, result, meta = {}) {
  const state = readBadgeState(home)
  const row = {
    session: String(sessionId || meta.session || '*'),
    verdict: result.verdict,
    symbol: result.symbol,
    label: result.label,
    words: Array.isArray(result.words) ? result.words.slice(0, 5) : [],
    finishKind: String(meta.finishKind || ''),
    at: new Date().toISOString(),
  }
  state.sessions[row.session] = row
  const keys = Object.keys(state.sessions)
  if (keys.length > 60) for (const k of keys.slice(0, keys.length - 60)) delete state.sessions[k]
  state.latest = row
  try {
    fs.mkdirSync(purgeDir(home), { recursive: true })
    fs.writeFileSync(badgePath(home), JSON.stringify({ latest: state.latest, sessions: state.sessions }, null, 2), 'utf8')
  } catch { /* 写不动不影响回复 */ }
  return row
}

export function clearBadges(home) {
  try { fs.rmSync(badgePath(home), { force: true }) } catch { /* ignore */ }
  return true
}

export function badgeSummary(home) {
  const state = readBadgeState(home)
  const latest = state.latest
  const rows = Object.entries(state.sessions).map(([session, row]) => ({ ...row, session }))
  return {
    latest: latest ? { ...latest, text: badgeText(latest) } : null,
    sessions: rows.map((row) => ({ ...row, text: badgeText(row) })),
  }
}

export function badgeSummaryText(home) {
  const status = badgeSummary(home)
  if (!status.latest) return '实时徽标：暂无判定'
  const lines = [`实时徽标：最近 ${status.latest.text}（${status.latest.verdict}${status.latest.words?.length ? ` · ${status.latest.words.join(',')}` : ''}）`]
  if (status.sessions.length > 1) {
    lines.push(`共 ${status.sessions.length} 个会话有记录`)
  }
  return lines.join('\n')
}

/**
 * 包一层流：透传原 chunk，收尾时追加一个 `badge` chunk。
 * @param {AsyncIterable<any>} stream
 * @param {{ onVerdict?: (info:any)=>void, sawToolCall?: boolean }} [opts]
 */
export async function* projectBadgeStream(stream, opts = {}) {
  const iterator = stream[Symbol.asyncIterator]()
  let text = ''
  let finishKind = ''
  let sawToolCall = Boolean(opts.sawToolCall)
  let emitted = false
  try {
    while (true) {
      const step = await iterator.next()
      if (step.done) break
      const chunk = step.value
      if (chunk && typeof chunk === 'object') {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        if (chunk.type === 'finish') {
          finishKind = typeof chunk.reason === 'string' ? chunk.reason : String(chunk.reason?.kind || finishKind)
        }
        if (chunk.type === 'tool-call-delta' || chunk.type === 'tool-call') sawToolCall = true
      }
      yield chunk
    }
    if (!emitted) {
      emitted = true
      const result = classifyReply(text, { finishKind, sawToolCall })
      const badge = { type: 'badge', symbol: result.symbol, label: result.label, verdict: result.verdict, words: result.words, text: badgeText(result) }
      try { await opts.onVerdict?.({ result, text, finishKind, sawToolCall }) } catch { /* 回调失败不影响回复 */ }
      yield badge
    }
  } finally {
    try { await iterator.return?.() } catch { /* ignore */ }
  }
}

/**
 * 挂到 llm/stream。
 * @param {any} ctx
 * @param {{ home: string, getConfig?: ()=>any, onVerdict?: (info:any)=>void, warn?: (m:string)=>void }} options
 */
export function installBadgeProjection(ctx, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null
  const home = options.home
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => BADGE_DEFAULTS
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  let disposed = false

  const handler = (...args) => {
    const next = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : args[0]
    if (disposed) return next()
    const stream = next()
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream
    let enabled = true
    try { enabled = ({ ...BADGE_DEFAULTS, ...(getConfig() || {}) }).badge !== false } catch { enabled = true }
    if (!enabled) return stream
    const reqOptions = args[0] && typeof args[0] === 'object' ? args[0] : {}
    const sessionId = String(reqOptions.sessionId || reqOptions.session?.id || reqOptions.session || reqOptions.agentId || '*')
    return projectBadgeStream(stream, {
      onVerdict: ({ result, text, finishKind }) => {
        try { recordBadge(home, sessionId, result, { finishKind }) } catch { /* ignore */ }
        try { options.onVerdict?.({ session: sessionId, result, text, finishKind }) } catch (error) {
          warn(`徽标回调出错：${String((error && error.message) || error)}`)
        }
      },
    })
  }

  let unsubscribe = null
  try {
    unsubscribe = ctx.on('llm/stream', handler)
  } catch (error) {
    warn(`实时徽标未接管：${String((error && error.message) || error)}`)
    return null
  }
  return {
    dispose() {
      disposed = true
      try { if (typeof unsubscribe === 'function') unsubscribe() } catch { /* ignore */ }
    },
  }
}

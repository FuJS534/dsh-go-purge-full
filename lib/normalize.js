// 输入归一化：用户消息发给模型之前，把可配置的敏感实体（域名、URL、邮箱、IP、
// 自定义词表…）换成占位代号；模型看到的是代号，输出（含流式文本与工具参数）回来
// 再按登记表还原。
//
// 为什么不直接改用户原文：只改「发给模型的请求视图」，会话记录与界面里仍是原文。
// 还原时只替换本进程登记过的占位符——本来就是用户文本里的占位符（`[[x]]`、
// 代码模板里的 `{{var}}` 之类）不会被误伤，因为我们的占位符带固定前缀。
function fnv1a(value) {
  const text = String(value || '')
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export const PLACEHOLDER_PREFIX = '⟦purge:'
export const PLACEHOLDER_SUFFIX = '⟧'
export const PLACEHOLDER_RE = /⟦purge:[A-Za-z0-9:_-]+⟧/g
export const PLACEHOLDER_SOURCE_SUMMARY = 'input-normalize'

export const NORMALIZE_DEFAULTS = Object.freeze({
  normalizeInput: true,
  normalizeBuiltins: true,
  normalizeTerms: [],
})

/** 内建敏感实体：顺序决定命中优先级（URL 里含域名，所以 URL 先匹配）。 */
const BUILTINS = [
  ['url', /https?:\/\/[^\s，。、；·）)】」>\]]+/gi],
  ['email', /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g],
  ['wallet', /\b0x[0-9a-fA-F]{40}\b/g],
  ['ipv4', /\b(?:\d{1,3}\.){3}\d{1,3}\b/g],
  ['ipv6', /\[[0-9a-fA-F:]{2,39}\]/g],
  ['handle', /(^|[\s，。（(])@[A-Za-z0-9_.-]{2,32}\b/gm],
  ['phone', /(?<!\d)1[3-9]\d{9}(?!\d)/g],
  [
    'domain',
    /\b[a-z0-9][a-z0-9-]{1,62}\.(?:com|net|org|cn|io|dev|app|co|top|xyz|ai|gg|me|tv|cc|info|biz|ru|uk|de|jp|edu|gov|local|lan|internal)\b/gi,
  ],
]

/** 占位符登记表：token -> 原文。每个插件实例一份，只在内存里。 */
export function createRegistry() {
  const byToken = new Map()
  const byKey = new Map()
  const CAP = 4000

  function register(kind, original) {
    const key = `${kind}|${original}`
    const existed = byKey.get(key)
    if (existed) return existed
    let digest = fnv1a(original).toString(36)
    let token = `${PLACEHOLDER_PREFIX}${kind}:${digest}${PLACEHOLDER_SUFFIX}`
    let n = 0
    while (byToken.has(token) && byToken.get(token) !== original) {
      n += 1
      token = `${PLACEHOLDER_PREFIX}${kind}:${digest}-${n}${PLACEHOLDER_SUFFIX}`
    }
    if (byToken.size >= CAP) {
      const first = byToken.keys().next().value
      byToken.delete(first)
    }
    byToken.set(token, original)
    byKey.set(key, token)
    return token
  }

  function lookup(token) {
    return byToken.get(token)
  }

  function entries() {
    return [...byToken.entries()].map(([token, original]) => ({ token, original }))
  }

  return { register, lookup, entries }
}

function normalizeTermsList(terms) {
  const out = []
  if (!Array.isArray(terms)) return out
  for (const item of terms) {
    if (typeof item === 'string' && item.trim()) out.push({ from: item.trim(), to: '' })
    else if (item && typeof item === 'object' && typeof item.from === 'string' && item.from.trim()) {
      out.push({ from: item.from.trim(), to: typeof item.to === 'string' ? item.to : '' })
    }
  }
  // 长词先替换：避免短词先命中把长词切碎
  out.sort((a, b) => b.from.length - a.from.length)
  return out
}

/**
 * 归一化一段文本。已经是占位符的片段原样保留（不会被二次替换）。
 * @param {string} text
 * @param {Array<string|{from:string,to?:string}>} [terms] 可配置词表
 * @param {{ registry?: ReturnType<typeof createRegistry>, builtins?: boolean }} [opts]
 */
export function normalizeText(text, terms = [], opts = {}) {
  const source = typeof text === 'string' ? text : ''
  if (!source) return { text: source, placeholders: [] }
  const registry = opts.registry || createRegistry()
  const builtins = opts.builtins !== false
  const list = normalizeTermsList(terms)
  const placeholders = []

  const chunks = source.split(/(⟦purge:[A-Za-z0-9:_-]+⟧)/g)
  const rewrite = (segment) => {
    if (!segment) return segment
    let out = segment
    for (const term of list) {
      if (!term.from || !out.includes(term.from)) continue
      const token = term.to ? term.to : registry.register('term', term.from)
      if (!term.to) placeholders.push({ token, original: term.from, kind: 'term' })
      out = out.split(term.from).join(token)
    }
    if (builtins) {
      for (const [kind, re] of BUILTINS) {
        re.lastIndex = 0
        if (kind === 'handle') {
          out = out.replace(re, (match, lead) => {
            const value = match.slice(lead.length)
            const token = registry.register(kind, value)
            placeholders.push({ token, original: value, kind })
            return `${lead}${token}`
          })
          continue
        }
        out = out.replace(re, (match) => {
          const token = registry.register(kind, match)
          placeholders.push({ token, original: match, kind })
          return token
        })
      }
    }
    return out
  }

  // 占位符本身不参与替换：按奇数下标（捕获组）区分
  const next = chunks.map((part, i) => (i % 2 === 1 ? part : rewrite(part))).join('')
  return { text: next, placeholders }
}

/** 还原文本里本进程登记过的占位符；未知占位符保持原样。 */
export function restoreText(text, registry) {
  const source = typeof text === 'string' ? text : ''
  if (!source || !source.includes(PLACEHOLDER_PREFIX) || !registry) return source
  return source.replace(PLACEHOLDER_RE, (token) => {
    const original = registry.lookup(token)
    return typeof original === 'string' ? original : token
  })
}

/** 递归还原对象里所有字符串字段里的已知占位符（用于流式 chunk / 工具参数）。 */
export function restoreDeep(value, registry, depth = 0) {
  if (typeof value === 'string') return restoreText(value, registry)
  if (!value || typeof value !== 'object' || depth > 4 || registry == null) return value
  if (Array.isArray(value)) return value.map((item) => restoreDeep(item, registry, depth + 1))
  const out = {}
  let changed = false
  for (const [key, item] of Object.entries(value)) {
    const next = restoreDeep(item, registry, depth + 1)
    if (next !== item) changed = true
    out[key] = next
  }
  return changed ? out : value
}

function isAuxiliary(message) {
  if (!message || message.role !== 'user') return true
  const kind = String(message?.source?.kind || '')
  if (kind && kind !== 'user' && kind !== 'human') return true
  if (String(message?.source?.form || '') === 'notice') return true
  return false
}

function isSystemish(text) {
  return /^\s*<(?:system-reminder|skill_content)\b/i.test(String(text || ''))
}

function rewriteContent(content, terms, registry, builtins) {
  if (typeof content === 'string') {
    if (!content.trim() || isSystemish(content)) return content
    return normalizeText(content, terms, { registry, builtins }).text
  }
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block
    if (!block.text.trim() || isSystemish(block.text)) return block
    const normalized = normalizeText(block.text, terms, { registry, builtins }).text
    if (normalized === block.text) return block
    changed = true
    return { ...block, text: normalized }
  })
  return changed ? next : content
}

/**
 * 改写一组请求消息里的用户消息。只碰 role === 'user' 的文本块：
 * 助手历史、工具结果、插件 notice 与 system-reminder 一律不碰。
 * @returns {{ messages: Array, changed: number }}
 */
export function normalizeMessages(messages, opts = {}) {
  if (!Array.isArray(messages) || !messages.length) return { messages, changed: 0 }
  if (opts.enabled === false) return { messages, changed: 0 }
  const registry = opts.registry || createRegistry()
  const terms = opts.terms
  const builtins = opts.builtins !== false
  let out = null
  let changed = 0
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    if (isAuxiliary(m)) continue
    const content = rewriteContent(m.content, terms, registry, builtins)
    if (content === m.content) continue
    if (!out) out = messages.slice()
    out[i] = { ...m, content }
    changed += 1
  }
  return { messages: out || messages, changed }
}

/**
 * 把流式输出里的占位符还原。占位符可能被拆到两个 chunk 里，
 * 所以尾部未闭合的 `⟦purge:` 需要先留在缓冲里，等下一个 chunk 或结束时再发。
 */
export function createRestoreTransform(registry) {
  let pending = ''
  const MAX_PENDING = 64

  const safeSplit = (text) => {
    const open = text.lastIndexOf('⟦')
    if (open === -1) return text.length
    if (text.indexOf(PLACEHOLDER_SUFFIX, open) !== -1) return text.length
    if (text.length - open >= MAX_PENDING) return text.length
    return open
  }

  return {
    push(text) {
      const chunk = typeof text === 'string' ? text : ''
      if (!registry || (!pending && !chunk.includes('⟦'))) return chunk
      const combined = pending + chunk
      const cut = safeSplit(combined)
      pending = combined.slice(cut)
      return restoreText(combined.slice(0, cut), registry)
    },
    flush() {
      const rest = restoreText(pending, registry)
      pending = ''
      return rest
    },
  }
}

/** 简单判断文本里有没有占位符。 */
export function hasPlaceholder(text) {
  return typeof text === 'string' && /⟦purge:[A-Za-z0-9:_-]+⟧/.test(text)
}

/**
 * 挂到 agent/pre-step：改写发给模型的用户消息。
 * @param {any} ctx
 * @param {{ getConfig?: () => any, onEvent?: (e:any)=>void, warn?: (m:string)=>void }} [options]
 */
export function installInputNormalize(ctx, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => NORMALIZE_DEFAULTS
  const registry = options.registry || createRegistry()
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null

  const handler = async (...args) => {
    const next = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null
    if (!next) return args[0]
    const decision = await next()
    try {
      const cfg = { ...NORMALIZE_DEFAULTS, ...(getConfig() || {}) }
      if (cfg.normalizeInput === false) return decision
      if (!decision || !Array.isArray(decision.messages)) return decision
      const { messages, changed } = normalizeMessages(decision.messages, {
        terms: cfg.normalizeTerms,
        builtins: cfg.normalizeBuiltins !== false,
        registry,
      })
      if (!changed) return decision
      try { onEvent?.({ changed }) } catch { /* 诊断失败不影响请求 */ }
      return { ...decision, messages }
    } catch (error) {
      warn(`输入归一化出错：${String((error && error.message) || error)}`)
      return decision
    }
  }

  let unsubscribe = null
  try {
    unsubscribe = ctx.on('agent/pre-step', handler, { global: true })
  } catch {
    try {
      unsubscribe = ctx.on('agent/pre-step', handler)
    } catch (error) {
      warn(`输入归一化未接管：${String((error && error.message) || error)}`)
      return null
    }
  }
  return {
    registry,
    dispose() {
      try { if (typeof unsubscribe === 'function') unsubscribe() } catch { /* ignore */ }
    },
  }
}

/**
 * 挂到 llm/stream：把流式输出里的占位符还原成原文。
 * 只还原登记表里存在的占位符；其它文本（含工具输出里的花括号/方括号模板）原样通过。
 */
export function installOutputRestore(ctx, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({})
  const registry = options.registry
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  let disposed = false

  const handler = (...args) => {
    const next = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : args[0]
    if (disposed) return next()
    let stream
    try { stream = next() } catch (error) { throw error }
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream
    let enabled = true
    try {
      const cfg = { ...NORMALIZE_DEFAULTS, ...(getConfig() || {}) }
      enabled = cfg.normalizeInput !== false
    } catch { enabled = true }
    if (!enabled) return stream
    return restoreStream(stream, registry)
  }

  let unsubscribe = null
  try {
    unsubscribe = ctx.on('llm/stream', handler)
  } catch (error) {
    warn(`输出还原未接管：${String((error && error.message) || error)}`)
    return null
  }
  return {
    dispose() {
      disposed = true
      try { if (typeof unsubscribe === 'function') unsubscribe() } catch { /* ignore */ }
    },
  }
}

export async function* restoreStream(stream, registry) {
  const transform = createRestoreTransform(registry)
  const iterator = stream[Symbol.asyncIterator]()
  try {
    while (true) {
      const step = await iterator.next()
      if (step.done) break
      const chunk = step.value
      if (!chunk || typeof chunk !== 'object') {
        yield chunk
        continue
      }
      const type = String(chunk.type || '')
      if (type === 'text-delta' && typeof chunk.text === 'string') {
        const text = transform.push(chunk.text)
        if (text) yield { ...chunk, text }
        continue
      }
      if (type === 'finish') {
        const rest = transform.flush()
        if (rest) yield { type: 'text-delta', text: rest }
        yield restoreDeep(chunk, registry)
        continue
      }
      yield restoreDeep(chunk, registry)
    }
    const rest = transform.flush()
    if (rest) yield { type: 'text-delta', text: rest }
  } finally {
    try { await iterator.return?.() } catch { /* ignore */ }
  }
}

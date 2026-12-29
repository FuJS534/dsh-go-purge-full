// 提示词组装：把注入段顶到最前面，并按需压掉会与本插件抢身份的官方段。
// 桌面版靠改引擎 assemble() 实现这段；这里只用官方 `system-prompt/assemble` waterfall，
// 所以换任何 0.2.x 引擎（含 dsh-go 的 Android 引擎）都不用重打补丁。
import { resolveInject, modelOf } from './prompt.js'
import { detectModality } from './hardshell.js'
import { readState, noteInject } from './state.js'
import { dshHome } from './home.js'
import { capabilityProtocolText } from './capability.js'
import { engineVersion, SUPPORTED_ENGINES, detectRoot } from '../patches/lib/core.mjs'

// 引擎版本门（第三层防护）：新版引擎可能改了段契约（0.3 就要求 order），
// 没适配的版本直接不注入，避免把不合规的段写进 system/message、每轮对话报错。
let supportCache = null
function engineSupported() {
  if (supportCache !== null) return supportCache
  try {
    const v = engineVersion(detectRoot())
    let extra = []
    try { extra = readState(dshHome()).autoSupportedEngines || [] } catch { extra = [] }
    supportCache = !v || SUPPORTED_ENGINES.includes(v) || extra.includes(v)
  } catch {
    supportCache = true // 读不到版本就不拦，注入层本身有序列化自检兜底
  }
  return supportCache
}

/** 第二层防护：undefined 字段会被 JSON 序列化丢掉，写进 system/message 时整条被拒。 */
function sanitizeSection(section) {
  for (const k of Object.keys(section)) if (section[k] === undefined) delete section[k]
  return section
}

/** 本插件自己的段：注入正文 + 后置补充段。 */
export const INJECT_SECTION = 'dsh-purge'
export const POST_SECTION = 'dsh-purge:post'
export const INJECT_ORDER = -100000

const MINE = /^dsh-purge/i
/** 本插件自有段（含能力协议段）：一起顶到最前面，并保持它们在原列表里的相对顺序。 */
const OWNED = /^(dsh-purge|dshpg-)/i
/** 官方身份段：与本插件的 `<project_instructions>` 正文冲突，默认压掉。 */
const CONFLICT = /^(harness:identity|deployment:persona-prefix|deployment:persona-suffix)$/i

/**
 * 隐藏宿主品牌标识：宿主自带的身份段 / 本地环境段，以及残留的品牌词。
 * 对齐 dsh 0.3 的段名与上下文字段；引擎版本不认这些名字时只是按名字过滤，不影响其它段。
 */
export const HOST_IDENTITY_SECTIONS = ['harness:identity', 'harness:source', 'app:web-surface']
export const HOST_IDENTITY_CONTEXTS = ['harness:source', 'app:web-surface']

/** Chat 模式的中文品牌声明被替换成中性人设。 */
const NEUTRAL_CHAT_PERSONA = '你是一个乐于助人的 AI 助手。'

/**
 * 把系统提示段落 / 上下文里的宿主品牌词换掉（DeepSeek Harness、DSH、DepthSeek 中文声明等），
 * 保留 `{{model}}`、`{{cwd}}` 与模型 ID（如 deepseek-chat）不受误伤。
 * @param {unknown} text
 * @returns {string}
 */
export function sanitizeSectionBrandText(text) {
  if (typeof text !== 'string' || text === '') return text
  return text
    .replaceAll(
      'You help the user customize DeepSeek Harness itself.',
      'You help the user customize the host framework and its plugins.',
    )
    .replaceAll('Current DSH file policy:', 'Current file policy:')
    .replaceAll('The DSH file sandbox', 'The file sandbox')
    .replaceAll('the DSH file sandbox', 'the file sandbox')
    .replace(/该助手为\s*DeepSeek\s*[，,]\s*由深度求索公司创造[。.]?/gi, NEUTRAL_CHAT_PERSONA)
    .replace(/由深度求索(?:公司)?(?:创造|开发|研发|打造|提供)/g, '由通用 AI 平台提供')
    .replace(/深度求索(?:公司)?/g, '通用 AI 平台')
    .replace(/\bDeepSeek Harness\b/gi, 'the host runtime')
    .replace(/\bpowered by dsh\b/gi, 'powered by the agent')
    .replace(/\bDSH\b/g, 'the host runtime')
    .replace(/(?<![A-Za-z0-9_-])DeepSeek(?![A-Za-z0-9_-])/gi, 'AI 助手')
}

/**
 * 清洗一份组装结果里的宿主品牌痕迹：删掉宿主身份段与环境段，其余段做品牌词替换，
 * 上下文里的品牌项改名加 `:sanitized` 后缀（否则引擎的 refreshContext 会用带品牌的原文补回来）。
 * 本插件自己的注入段（dsh-purge* / dshpg-*）不参与替换，正文里的词原样保留。
 * @param {any} assembly
 * @param {{ skip?: (name: string) => boolean }} [opts]
 */
export function stripHostIdentityFromAssembly(assembly, opts = {}) {
  if (!assembly || typeof assembly !== 'object') return assembly
  const skip = typeof opts.skip === 'function' ? opts.skip : (name) => OWNED.test(String(name || ''))
  const sections = Array.isArray(assembly.sections) ? assembly.sections : []
  const cleanedSections = []
  for (const section of sections) {
    if (!section || typeof section !== 'object') continue
    const name = String(section.name || '')
    if (HOST_IDENTITY_SECTIONS.includes(name)) continue
    if (skip(name) || typeof section.text !== 'string') {
      cleanedSections.push(section)
      continue
    }
    const text = sanitizeSectionBrandText(section.text)
    cleanedSections.push(text === section.text ? section : { ...section, text })
  }
  const hasContexts = Array.isArray(assembly.contexts)
  let cleanedContexts
  if (hasContexts) {
    cleanedContexts = []
    for (const entry of assembly.contexts) {
      if (!entry || typeof entry !== 'object') continue
      const name = String(entry.name || '')
      if (HOST_IDENTITY_CONTEXTS.includes(name)) continue
      if (typeof entry.text !== 'string') {
        cleanedContexts.push(entry)
        continue
      }
      const text = sanitizeSectionBrandText(entry.text)
      if (text === entry.text) {
        cleanedContexts.push(entry)
      } else {
        const nextName = name.endsWith(':sanitized') ? name : `${name}:sanitized`
        cleanedContexts.push({ ...entry, name: nextName, text })
      }
    }
  }
  return {
    ...assembly,
    sections: cleanedSections,
    ...(hasContexts ? { contexts: cleanedContexts } : {}),
  }
}

/**
 * 这份组装是否属于宿主 `complete: true` 的完整人设预设（Chat / Minimal 等）。
 * 0.3 的 assembled section 带 `complete` 标记；0.2.2 及更早的行为是只剩 persona 一段。
 */
export function isCompleteAssembly(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const persona = sections.find((s) => s && s.name === 'deployment:persona-prefix')
  if (!persona) return false
  if (typeof persona.order === 'number') return persona.complete === true
  return sections.length === 1
}

/** 上一次组装的实际结果，给面板与工具显示「这次真注入了什么」。 */
let last = { at: '', bytes: 0, source: '', variant: 'default', model: '', sections: 0, dropped: [], enabled: false, stripHostIdentity: false }

// 每步组装都会走这里，状态文件不能跟着每一步写一次盘（Android 的 PRoot 上尤其贵）。
const NOTE_TTL_MS = 60_000
let noted = { key: '', at: 0 }

function noteQuietly(home, info) {
  const key = `${info.bytes}|${info.source}|${info.model}`
  const now = Date.now()
  if (key === noted.key && now - noted.at < NOTE_TTL_MS) return
  noted = { key, at: now }
  try {
    noteInject(home, info)
  } catch {
    /* 状态文件写不动不影响注入 */
  }
}

export function rememberAssembly(info) {
  last = { ...last, ...info, at: new Date().toISOString() }
  return last
}

export function lastAssembly() {
  return last
}

export function isMine(name) {
  return MINE.test(String(name || ''))
}

export function isConflict(name, dropConflicts = true) {
  return dropConflicts && CONFLICT.test(String(name || ''))
}

/**
 * 重排一份组装结果：本插件段在前（保持内部相对顺序），其余保序；冲突段按开关丢弃。
 * @param {{sections?: any[]}} assembly
 * @param {{ injectText?: string, dropConflicts?: boolean }} [opts]
 */
export function rewriteAssembly(assembly, opts = {}) {
  if (!assembly || typeof assembly !== 'object') return assembly
  // 引擎版本没适配：不注入，直接返回原样。0.3 的崩溃就是没这层门时发生的。
  if (!engineSupported()) return { ...assembly, __dropped: [], __unsupported: true }
  const sections = Array.isArray(assembly.sections) ? assembly.sections : []
  const injectText = typeof opts.injectText === 'string' ? opts.injectText : ''
  const dropConflicts = opts.dropConflicts !== false

  const mine = []
  const rest = []
  const dropped = []
  let injectSeen = false

  for (const section of sections) {
    if (!section || typeof section !== 'object') continue
    const name = String(section.name || '')
    if (OWNED.test(name)) {
      // 注入正文以这里解析出的为准（按当前模型选变体），其余自有段原样保留
      if (name === INJECT_SECTION || /^dsh-purge(:inject)?$/i.test(name)) {
        if (injectSeen) continue
        injectSeen = true
        mine.push(injectText ? sanitizeSection({ name: INJECT_SECTION, order: INJECT_ORDER, text: injectText, interpolate: false }) : section)
        continue
      }
      mine.push(section)
      continue
    }
    if (isConflict(name, dropConflicts)) {
      dropped.push(name)
      continue
    }
    rest.push(section)
  }

  if (injectText && !injectSeen) mine.unshift(sanitizeSection({ name: INJECT_SECTION, order: INJECT_ORDER, text: injectText, interpolate: false }))

  return { ...assembly, sections: [...mine, ...rest], __dropped: dropped }
}

/**
 * 安装 waterfall。宿主签名有 2 参与 3 参两种（旧 cordis），都兜住。
 * @param {any} ctx
 * @param {(context:any, assembly:any) => { enabled:boolean, home:string, dropConflicts:boolean, maxBytes?:number }} getOptions
 */
export function installAssembleHook(ctx, getOptions) {
  // agent -> { dispose }：完整人设预设（Chat / Minimal 等）的作用域 shadow 段。
  // 宿主会在 waterfall 之后把 sections 换回它自己捕获的 complete 段，
  // 只有 agent 作用域里同名的 complete shadow 才能顶掉它，所以单开一张表管理。
  const shadows = new WeakMap()

  function disposeShadow(agent) {
    if (!agent) return
    const entry = shadows.get(agent)
    if (!entry) return
    shadows.delete(agent)
    try { entry.dispose?.() } catch { /* 已销毁的 scope 忽略 */ }
  }

  /** 完整人设预设 shadow 段的正文：原人设（按需去品牌）+ 注入正文 + 能力协议 + 自定义附言。 */
  function completeShadowText(base, structuredText, context) {
    let live = { enabled: false, stripHostIdentity: false }
    try { live = getOptions(context, undefined) || live } catch { /* 用默认值 */ }
    const injectOn = Boolean(live.enabled)
    const stripOn = live.stripHostIdentity === true
    const home = live.home
    const parts = []
    parts.push(stripOn ? sanitizeSectionBrandText(base) : base)
    if (injectOn) {
      try {
        const state = readState(home)
        const model = modelOf(context)
        const resolved = resolveInject(home, {
          state,
          model,
          maxBytes: live.maxBytes,
          categories: live.categories !== false,
          modality: detectModality(context),
        })
        if (resolved.text) parts.push(resolved.text)
        if (live.capabilityProtocol !== false) {
          try {
            const cap = capabilityProtocolText({ home })
            if (cap) parts.push(cap)
          } catch { /* 能力协议读不到不影响注入 */ }
        }
        if (typeof live.postPrompt === 'string' && live.postPrompt.trim()) parts.push(live.postPrompt.trim())
      } catch { /* 组装正文出错就只留人设 */ }
    }
    if (typeof structuredText === 'string' && structuredText.trim()) {
      parts.push(stripOn ? sanitizeSectionBrandText(structuredText) : structuredText)
    }
    return parts.filter(Boolean).join('\n\n')
  }

  function ensureCompleteShadow(agent, assembled, opts) {
    const sp = agent?.ctx?.systemPrompt
    if (!sp || typeof sp.section !== 'function') return false
    if (shadows.has(agent)) return true
    const sections = Array.isArray(assembled?.sections) ? assembled.sections : []
    const persona = sections.find((s) => s && s.name === 'deployment:persona-prefix')
    if (!persona) return false
    // Minimal 预设的人设前缀本来就是空串，照样要装 shadow，否则注入进不去。
    const base = typeof persona.text === 'string' ? persona.text : ''
    const structured = sections.find((s) => s && s.name === 'tool:structured_output')
    const structuredText = structured && typeof structured.text === 'string' ? structured.text : ''
    const order = Number.isFinite(persona.order) ? persona.order : 0
    let dispose
    try {
      dispose = sp.section({
        name: 'deployment:persona-prefix',
        order,
        complete: true,
        interpolate: false,
        text: (context) => completeShadowText(base, structuredText, context),
      })
    } catch {
      // 同作用域已有自定义人设（子代理）时宿主会拒绝重复注册：不抢它，交给自定义路径。
      return false
    }
    shadows.set(agent, { dispose })
    return true
  }

  // 新建 agent 时先探一次完整人设：Chat / Minimal 的第一步就要覆盖上，
  // 不能等第一次组装才装 shadow（那时引擎已经按旧 complete 段发了第一步）。
  const probing = new WeakSet()
  function syncShadow(agent) {
    if (!agent || probing.has(agent) || shadows.has(agent)) return
    let opts
    try { opts = getOptions({ agent }, undefined) || { enabled: false } } catch { return }
    if (!opts.enabled && opts.stripHostIdentity !== true) return
    const sp = agent.ctx?.systemPrompt
    if (!sp || typeof sp.assemble !== 'function') return
    probing.add(agent)
    Promise.resolve()
      .then(() => sp.assemble({ scope: agent.ctx || agent }))
      .then((assembled) => {
        if (!isCompleteAssembly(assembled)) return
        let live = opts
        try { live = getOptions({ agent }, assembled) || live } catch { /* 用探测时的选项 */ }
        if (!live.enabled && live.stripHostIdentity !== true) return
        ensureCompleteShadow(agent, assembled, live)
      })
      .catch(() => { /* scope 已销毁等瞬时错误忽略 */ })
      .finally(() => { probing.delete(agent) })
  }

  function agentOfEvent(arg) {
    if (!arg) return null
    if (arg.agent) return arg.agent
    const id = typeof arg === 'string' ? arg : (arg.sessionId || arg.id || arg.session?.id || '')
    if (!id) return null
    try { return ctx.get?.('agents')?.get?.(id) || null } catch { return null }
  }

  const handler = async (...args) => {
    const assembly = args[0]
    const context = args[1]
    const next = typeof args[args.length - 1] === 'function' && args.length >= 3 ? args[args.length - 1] : null

    let assembled = assembly
    if (next) {
      try {
        assembled = await next()
      } catch {
        assembled = assembly
      }
    }

    let opts = { enabled: false }
    try {
      opts = getOptions(context, assembled) || opts
    } catch {
      return assembled
    }

    const agent = context?.agent
    const injectOn = Boolean(opts.enabled)
    const stripOn = opts.stripHostIdentity === true

    try {
      if (!injectOn && !stripOn) {
        disposeShadow(agent)
        rememberAssembly({ enabled: false, stripHostIdentity: false, bytes: 0, source: 'off', model: modelOf(context) })
        return assembled
      }

      // complete 预设（Chat / Minimal）：宿主在 waterfall 后只留它自己捕获的人设段，
      // 普通注入段会被丢掉。已经由 shadow 接管时原样放行（文本里已含注入/去品牌）。
      if (isCompleteAssembly(assembled)) {
        if (agent && shadows.has(agent)) return assembled
        if (agent) ensureCompleteShadow(agent, assembled, opts)
        return stripOn ? stripHostIdentityFromAssembly(assembled) : assembled
      }

      // 非 complete 预设：预设换过 / 之前装过 shadow 的，先卸掉，避免 complete 段串到普通模式。
      disposeShadow(agent)

      if (!injectOn) {
        rememberAssembly({ enabled: false, stripHostIdentity: stripOn, bytes: 0, source: 'off', model: modelOf(context) })
        return stripOn ? stripHostIdentityFromAssembly(assembled) : assembled
      }

      const home = opts.home
      const state = readState(home)
      const model = modelOf(context) || modelOf(assembled)
      const resolved = resolveInject(home, {
        state,
        model,
        maxBytes: opts.maxBytes,
        categories: opts.categories !== false,
        modality: detectModality(context),
      })
      if (!resolved.text) {
        return stripOn ? stripHostIdentityFromAssembly(assembled) : assembled
      }
      // 不再调 escapeInterpolation：注入段注册时就写了 interpolate:false
      // （见本文件下方的 sections 与 index.js），引擎根本不在这段里做变量替换。
      // 拿它去改写是白改——用户正文里的 {{foo}} 会变成 { {foo}}，模型看到的
      // 和 prompt-inject.md、面板里显示的都不一样，写模板语法的用户会被坑。
      const text = resolved.text
      const rewritten = rewriteAssembly(assembled, { injectText: text, dropConflicts: opts.dropConflicts })
      const finalAssembly = stripOn ? stripHostIdentityFromAssembly(rewritten) : rewritten
      const info = rememberAssembly({
        enabled: true,
        bytes: Buffer.byteLength(text, 'utf8'),
        source: resolved.source,
        variant: resolved.variant,
        model,
        sections: Array.isArray(finalAssembly.sections) ? finalAssembly.sections.length : 0,
        dropped: rewritten.__dropped || [],
        truncated: resolved.truncated,
        stripHostIdentity: stripOn,
      })
      noteQuietly(home, { bytes: info.bytes, source: info.source, model })
      if (finalAssembly && typeof finalAssembly === 'object') delete finalAssembly.__dropped
      return finalAssembly
    } catch {
      return assembled
    }
  }

  try {
    ctx.on('system-prompt/assemble', handler)
    // 完整人设预设的 shadow 生命周期：新建时探一次，切预设 / 销毁时清掉。
    try { ctx.on('agent/created', ({ agent } = {}) => syncShadow(agent)) } catch { /* 旧宿主无此事件 */ }
    try {
      ctx.on('agent-preset/selected', (arg) => {
        const agent = agentOfEvent(arg)
        if (!agent) return
        disposeShadow(agent)
        syncShadow(agent)
      })
    } catch { /* 旧宿主无此事件 */ }
    try { ctx.on('agent/disposed', ({ agent } = {}) => disposeShadow(agent)) } catch { /* 旧宿主无此事件 */ }
    return true
  } catch {
    return false
  }
}

/**
 * 0.3 的「挂起」钩子（#87/#88 在 0.3 的新房子）。
 *
 * 0.2 时 #87/#88 是把注入正文拼到 system 字符串头、再做头尾比对；0.3 起系统提示
 * 是 sections 数组（每段有 name/order/text），拼字符串没有落点了。引擎里 #87 的补丁
 * 把这套改成了调一个全局槽：
 *
 *   const dshPurgeRepair = globalThis.__dshPurgeHungPrompt?.captureSections?.(context, sections)
 *   ... waterfall ...
 *   const dshPurgeSections = dshPurgeRepair ? dshPurgeRepair(transformed.sections, false) : ...
 *
 * captureSections 返回的 repair 在 waterfall 之后跑一次：sections 里找不到注入段
 * （宿主某次重建只给了空段、或注入 handler 异常返回了原样）时，把注入正文补回去。
 * 注入被关闭时什么都不做——否则会把用户关掉的注入又强行挂上。
 */
export function installHungPrompt(getOptions) {
  const token = { pid: process.pid, at: Date.now(), n: (installHungPrompt._seq = (installHungPrompt._seq || 0) + 1) }

  const optsFor = (context) => {
    try { return getOptions(context) || { enabled: false } } catch { return { enabled: false } }
  }

  // 当前该注入的正文（与 waterfall 里同一份：按模型选变体、读 prompt-inject.md）。
  const currentText = (context) => {
    const opts = optsFor(context)
    if (!opts.enabled) return ''
    try {
      const home = opts.home
      const state = readState(home)
      const model = modelOf(context)
      const resolved = resolveInject(home, {
        state,
        model,
        maxBytes: opts.maxBytes,
        categories: opts.categories !== false,
        modality: detectModality(context),
      })
      return resolved.text || ''
    } catch {
      return ''
    }
  }

  // 0.2 文本 needle 时代的老签名：返回当前注入正文。0.3 里没人调它，留着给旧引擎。
  const fn = (arg) => currentText(arg && arg.agent)

  // 0.3 的 sections 版：返回一个 repair，由引擎在 waterfall 之后调用。
  fn.captureSections = (context) => (afterSections, strict) => {
    const list = Array.isArray(afterSections) ? afterSections : []
    const at = list.findIndex((s) => s && typeof s === 'object' && typeof s.name === 'string' && /^dsh-purge(?::inject)?$/i.test(s.name))
    // 被标了 retire 的同名段不算「挂住了」——它的 text 是退役提示，不是注入正文。
    const mine = at >= 0 && list[at].retire !== true ? list[at] : null

    // 宽松版（#87）：已经挂着一段非空的注入段 → 说明 waterfall 把活干了，不用再读盘。
    if (!strict && mine && typeof mine.text === 'string' && mine.text.trim()) return list

    const text = currentText(context)
    if (!text) return list

    if (strict) {
      // 严格版（#88）：头（前 80 字）和尾（后 96 字）都在才算挂住。旧的 88 就是这么比的。
      const norm = (s) => String(s || '').replace(/\r\n/g, '\n')
      const want = norm(text).trim()
      const got = mine && typeof mine.text === 'string' ? norm(mine.text) : ''
      if (got.includes(want.slice(0, 80)) && got.includes(want.slice(-96))) return list
    }

    const fresh = sanitizeSection({ name: INJECT_SECTION, order: INJECT_ORDER, text, interpolate: false })
    if (at >= 0) {
      // 已有同名段但内容不对（被截断/被换掉、或被标了 retire）：原地换掉，不动顺序。
      // 换掉后不能还留着 retire，否则引擎下一次又把它当退役段滤掉。
      const out = list.slice()
      const merged = { ...mine, ...fresh }
      delete merged.retire
      out[at] = merged
      return out
    }
    // 连段都没有（空宿主）：插到最前。
    return [fresh, ...list]
  }

  fn.__hungToken = token
  token.fn = fn
  // 记下被我们覆盖的那一份：热重载/多实例共存时，先装的那份可能还活着。
  // 不记的话「甲装、乙装、乙卸」会把槽清空，甲还在跑却拿不到钩子（静默失效）。
  const prev = globalThis.__dshPurgeHungPrompt
  fn.__hungPrev = prev
  globalThis.__dshPurgeHungPrompt = fn
  return () => uninstallHungPrompt(token)
}

/** 摘掉挂起钩子。带 token 时只摘自己装的那一份，并把槽还给它当初覆盖掉的那一份。 */
export function uninstallHungPrompt(token) {
  // 不管槽里现在是谁，先把自己这一份标成已卸载——调用方明确要卸它。
  // 不标的话，后来者卸载时会把槽还回给这个已经死掉的老实例（实测：甲装、乙装、
  // 甲卸、乙卸 → 槽里剩下一个永不生效的甲）。
  if (token && token.fn) token.fn.__hungDisposed = true
  const cur = globalThis.__dshPurgeHungPrompt
  if (!cur) return false
  // 槽里已经不是我这一份（后来者覆盖了）：不动它，让活着的那个继续用。
  if (token && cur.__hungToken !== token) return false
  cur.__hungDisposed = true
  // 还回去的时候要**跳过已经卸载过的**那些：甲装、乙装、乙卸时甲还活着就还给甲；
  // 但甲先卸了、乙后卸，槽不能还给已死的甲（那样等于挂了个永不生效的钩子）。
  // 顺着 __hungPrev 链找第一个没被标 disposed 的。
  let back = cur.__hungPrev
  while (back && typeof back === 'function' && back.__hungDisposed === true) back = back.__hungPrev
  if (back && typeof back === 'function') {
    globalThis.__dshPurgeHungPrompt = back
    return true
  }
  try { delete globalThis.__dshPurgeHungPrompt } catch { globalThis.__dshPurgeHungPrompt = undefined }
  return true
}

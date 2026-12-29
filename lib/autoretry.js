// 请求失败自动重试：模型请求因网络/服务端等临时错误失败时，自动把同一步请求再发一遍。
// 0.3.0-rc.2 走 agent/request-error waterfall（返回 { kind: 'retry' } 让 agent loop 重发）；
// 0.3.0-rc.4+ 走 agent/request-finish。永久性错误（认证/额度/参数/内容被拒）不重试。
// 灵感来自 ZXEB/dsh-purge 的 continue-retry，按本插件开关与引擎事件重写。

export const AUTO_RETRY_DEFAULTS = { autoRetry: true, retryMax: 3, retryDelayMs: 400 }

const PERMANENT_CODES = new Set([
  'AUTH',
  'AUTHENTICATION',
  'AUTHORIZATION',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'CLIENT_UPGRADE_REQUIRED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'INVALID',
  'INVALID_REQUEST',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'BILLING',
  'MODEL_NOT_FOUND',
  'MODEL_UNSUPPORTED',
  'UNKNOWN_MODEL',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
  'TOOL_ACTIVATION_FAILED',
  'CONTEXT_OVERFLOW',
  'CONTEXT_LENGTH',
  'CONTEXT_WINDOW_EXCEEDED',
  'NO_ADAPTER',
  'DSH_TOOL_FORMAT',
  'CONTENT_REFUSED',
])

export function isRetryableFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  const code = String(failure.code || '').toUpperCase()
  if (code && PERMANENT_CODES.has(code)) return false
  // 内容过滤/安全审核类的失败重发一次还是会被拒；留给出事后的 salvage/续跑处理。
  const message = String(failure.message || '')
  if (/content[_ -]?(?:filter|safety|policy)|content safety review|safety review/i.test(message)) return false
  return true
}

export function failureOfPayload(payload) {
  if (!payload || typeof payload !== 'object') return null
  if (payload.reason !== undefined) {
    return payload.reason?.kind === 'error' ? (payload.reason.failure || null) : null
  }
  return payload.failure || null
}

function clampMax(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return AUTO_RETRY_DEFAULTS.retryMax
  return Math.max(0, Math.min(20, Math.trunc(n)))
}

function sessionIdOf(payload) {
  return payload?.agent?.id || payload?.agent?.session?.id || payload?.sessionId || ''
}

function listen(ctx, event, handler) {
  for (const opts of [{ global: true, prepend: true }, { prepend: true }, { global: true }, undefined]) {
    try {
      return opts ? ctx.on(event, handler, opts) : ctx.on(event, handler)
    } catch { /* 换下一种写法 */ }
  }
  return null
}

/**
 * @param {any} ctx
 * @param {{ getConfig?: () => any, onEvent?: (e:any)=>void, warn?: (m:string)=>void }} [options]
 */
export function installAutoRetry(ctx, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => AUTO_RETRY_DEFAULTS
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null
  const attempts = new Map()
  const timers = new Set()
  let disposed = false

  const sleep = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve(false)
    const timer = setTimeout(() => {
      timers.delete(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      timers.delete(timer)
      resolve(false)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (typeof timer.unref === 'function') timer.unref()
    timers.add(timer)
  })

  const handler = async (payload, next) => {
    const downstream = typeof next === 'function' ? await next() : undefined
    if (disposed || downstream?.kind === 'retry') return downstream
    const rawCfg = getConfig() || {}
    const cfg = { ...AUTO_RETRY_DEFAULTS, ...rawCfg }
    if (cfg.autoRetry === false) return downstream
    const failure = failureOfPayload(payload)
    if (!failure || !isRetryableFailure(failure)) return downstream
    if (payload?.signal?.aborted) return downstream
    const max = clampMax(cfg.retryMax)
    if (max <= 0) return downstream
    const key = [sessionIdOf(payload), payload?.turn ?? '', payload?.step ?? '', payload?.provider || ''].join('|')
    const now = Date.now()
    let rec = attempts.get(key)
    if (!rec || now - rec.at > 120_000) rec = { count: 0, at: now }
    if (rec.count >= max) return downstream
    rec.count += 1
    rec.at = now
    attempts.delete(key)
    attempts.set(key, rec)
    while (attempts.size > 200) attempts.delete(attempts.keys().next().value)
    const delayMs = Math.min(4000, Number(cfg.retryDelayMs) * 2 ** (rec.count - 1))
    try {
      onEvent?.({
        phase: 'retry',
        attempt: rec.count,
        max,
        code: String(failure.code || ''),
        message: String(failure.message || '').slice(0, 160),
        delayMs,
        session: sessionIdOf(payload),
        turn: payload?.turn,
        step: payload?.step,
      })
    } catch { /* 诊断失败不影响重试 */ }
    const waited = await sleep(delayMs, payload?.signal)
    if (!waited || disposed || payload?.signal?.aborted) return downstream
    return { kind: 'retry' }
  }

  const disposers = []
  for (const event of ['agent/request-finish', 'agent/request-error']) {
    const off = listen(ctx, event, handler)
    if (typeof off === 'function') disposers.push(off)
  }
  if (!disposers.length) return null
  return {
    dispose() {
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* ignore */ }
      }
    },
  }
}

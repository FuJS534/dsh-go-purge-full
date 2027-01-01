// 模型名归一化：同一个模型在不同接入方式下名字不一样
// （openrouter/anthropic/claude-sonnet-4、openai:gpt-4o、custom-xxx/model、name@provider），
// 直接按原始串匹配 skipInjectModels / byModel / 模型族时会漏。这里统一剥前缀 + 小写。

/** 路由/中转前缀：`provider/xxx`、`provider:xxx`、`custom-xxx/yyy`。可叠多层。 */
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*[/:](?=[A-Za-z0-9])/

/** 去掉 `@provider` 尾巴与多层路由前缀，保留模型本名大小写。 */
export function stripModelPrefix(model) {
  let s = String(model || '').trim()
  if (!s) return ''
  s = s.replace(/@[^@]*$/, '').trim()
  let guard = 0
  while (guard < 8 && PREFIX_RE.test(s)) {
    const next = s.replace(PREFIX_RE, '')
    if (!next) break
    s = next
    guard += 1
  }
  return s.trim()
}

/** 归一化模型名：剥前缀 + 小写。比较一律走这个。 */
export function normalizeModelName(model) {
  return stripModelPrefix(model).toLowerCase()
}

/** 比较候选：原串、小写原串、剥前缀本名、归一化本名（去重去空）。 */
export function modelNameVariants(model) {
  const raw = String(model || '').trim()
  if (!raw) return []
  const core = stripModelPrefix(raw)
  const out = [raw, raw.toLowerCase(), core, core.toLowerCase()]
  return [...new Set(out.filter(Boolean))]
}

/** 一条模型名是否命中若干正则/字符串模式——原串与剥前缀后的本名都试。 */
export function matchesModelPatterns(model, patterns) {
  const list = Array.isArray(patterns) ? patterns : []
  if (!list.length) return false
  const variants = modelNameVariants(model)
  if (!variants.length) return false
  for (const pattern of list) {
    let re = pattern
    if (!(pattern instanceof RegExp)) {
      try { re = new RegExp(String(pattern), 'i') } catch { continue }
    }
    for (const v of variants) {
      if (re.global || re.sticky) re.lastIndex = 0
      if (re.test(v)) return true
    }
  }
  return false
}

/**
 * 按模型名查 byModel 里的绑定：先精确，再大小写不敏感，最后剥前缀后比归一化名。
 * 返回 { key, value }；没有命中返回 null。
 */
export function findModelBinding(byModel, model) {
  if (!byModel || typeof byModel !== 'object') return null
  const raw = String(model || '').trim()
  if (!raw) return null
  if (typeof byModel[raw] === 'string' && byModel[raw]) return { key: raw, value: byModel[raw] }
  const lower = raw.toLowerCase()
  for (const [key, value] of Object.entries(byModel)) {
    if (!value) continue
    if (key.toLowerCase() === lower) return { key, value }
  }
  const norm = normalizeModelName(raw)
  if (!norm) return null
  for (const [key, value] of Object.entries(byModel)) {
    if (!value) continue
    if (normalizeModelName(key) === norm) return { key, value }
  }
  return null
}

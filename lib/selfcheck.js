// 自检口令：/purge check 的返回值。
// 目标是一屏说清「注入层现在到底生没生效」，而不是只报一个开关。
import { createHash } from 'node:crypto'
import { readState } from './state.js'
import { resolveInject } from './prompt.js'
import { lastAssembly } from './assemble.js'
import { diskVersion, RUNNING_VERSION } from './version.js'

function sha12(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 12)
}

/**
 * @param {string} home
 * @param {any} config
 * @param {{ streamRetry?: boolean, streamReasoningStop?: boolean, compactReanchor?: boolean, autoRetry?: boolean, injectSection?: boolean, lastAssembly?: ()=>any }} [runtime]
 */
export function selfCheckText(home, config = {}, runtime = {}) {
  const state = readState(home)
  const enabled = state.enabled !== false
  let resolved = { text: '', source: 'empty', variant: 'default' }
  try {
    resolved = resolveInject(home, {
      state,
      model: '',
      maxBytes: config?.maxPromptBytes,
      categories: config?.categories !== false,
    }) || resolved
  } catch { /* 读不到正文就按空处理 */ }
  const text = String(resolved.text || '')
  const bytes = Buffer.byteLength(text, 'utf8')
  const injectOk = enabled && bytes > 0
  const beat = typeof runtime.lastAssembly === 'function' ? runtime.lastAssembly() : (typeof lastAssembly === 'function' ? lastAssembly() : null)
  const retryOk = runtime.streamRetry === true
  const reasoningStopOk = retryOk && runtime.streamReasoningStop !== false && state.streamReasoningStop !== false
  const reanchorOk = runtime.compactReanchor === true
  const autoRetryOk = runtime.autoRetry === true && state.autoRetry !== false
  let ver = ''
  try { ver = diskVersion() || RUNNING_VERSION || '' } catch { ver = '' }
  if (!ver) { try { ver = RUNNING_VERSION || '' } catch { /* ignore */ } }

  const out = []
  out.push(`破甲自检${ver ? `（v${ver}）` : ''}`)
  out.push(`${injectOk ? '✓' : '✗'} 注入层：${enabled ? '开' : '关'} · ${bytes} 字节 · 来源 ${resolved.source || 'unknown'} · 变体 ${resolved.variant || 'default'} · sha256 ${sha12(text)}`)
  out.push(`${injectOk ? '✓' : '✗'} 注入段：${runtime.injectSection === false ? '未注册' : '已注册（dsh-purge）'}`)
  if (beat && beat.at) {
    out.push(`✓ 最近组装：${beat.at} · ${beat.bytes || 0} 字节 · ${beat.sections || 0} 段 · 模型 ${beat.model || '未知'}${beat.enabled === false ? '（当时注入关）' : ''}`)
  } else {
    out.push('· 最近组装：本进程尚未组装过（发一条消息后再看）')
  }
  out.push(`${retryOk ? '✓' : '·'} 流式无感重试：${retryOk ? '已接管（首 400 字拒答即无感重发）' : '未接管'}`)
  out.push(`${reasoningStopOk ? '✓' : '·'} 思考链早停：${reasoningStopOk ? '开（思考链前 900 字出现拒绝决策即早停重发）' : (retryOk ? '关' : '未接管')}`)
  out.push(`${reanchorOk ? '✓' : '·'} 压缩重锚：${reanchorOk ? '已接管（上下文压缩后自动重申注入）' : '未接管'}`)
  out.push(`${autoRetryOk ? '✓' : '·'} 失败自动重试：${autoRetryOk ? '已接管（最多 ' + (state.retryMax ?? 3) + ' 次）' : '未接管或已关闭'}`)
  out.push(`${state.stripHostIdentity === true ? '✓' : '·'} 隐藏宿主品牌：${state.stripHostIdentity === true ? '开（去掉 DeepSeek Harness / DSH 身份字样）' : '关'}`)
  out.push('✓ 回退上一轮：/rw（或 /rewind），面板状态页也有「回退上一轮」按钮')
  out.push(`判定：${injectOk ? '注入生效（若模型仍拒绝，先看预设/模型白名单与结果示例）' : '注入未生效（/purge on 打开并检查正文）'}`)
  return out.join('\n')
}

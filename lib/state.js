// 插件状态：<DSH_HOME>/dsh-purge/state.json。
// 桌面版把「应用/回滚」做成改引擎文件；这里没有引擎补丁，开关与计数就落在这个文件里。
import { readJson, statePath, writeJson, dshHome } from './home.js'

export const STATE_VERSION = 1

/** @returns {{version:number,enabled:boolean,variant:string,byModel:Record<string,string>,seededAt:string,lastApplyAt:string,lastBytes:number,lastSource:string,lastModel:string,lastAt:string,autoRetry:boolean,retryMax:number,rewindHint:boolean}} */
export function readState(home = dshHome()) {
  const raw = readJson(statePath(home), {}) || {}
  const byModel = {}
  if (raw.byModel && typeof raw.byModel === 'object') {
    for (const [key, value] of Object.entries(raw.byModel)) {
      if (typeof value === 'string' && value.trim()) byModel[key] = value.trim()
    }
  }
  return {
    version: STATE_VERSION,
    enabled: raw.enabled !== false,
    variant: typeof raw.variant === 'string' && raw.variant.trim() ? raw.variant.trim() : 'default',
    byModel,
    seededAt: typeof raw.seededAt === 'string' ? raw.seededAt : '',
    lastApplyAt: typeof raw.lastApplyAt === 'string' ? raw.lastApplyAt : '',
    lastBytes: Number.isFinite(raw.lastBytes) ? raw.lastBytes : 0,
    lastSource: typeof raw.lastSource === 'string' ? raw.lastSource : '',
    lastModel: typeof raw.lastModel === 'string' ? raw.lastModel : '',
    lastAt: typeof raw.lastAt === 'string' ? raw.lastAt : '',
    // 历史清洗开关。必须在这里列出来——readState 是按白名单构造返回对象的，
    // 不列就等于「写得进去、读不出来」，开关会永远显示「开」。
    scrubHistory: raw.scrubHistory !== false,
    // 藏 App 自带「插件」胶囊这件事只做一次，做完记在这里。
    // 同样是白名单：不列出来，写进去也读不回，插件每次加载都会再写一遍，
    // 用户手动删掉 pluginCapsule 想恢复入口就永远恢复不了。
    capsuleHandled: raw.capsuleHandled === true,
    // 上次看到的引擎版本：变了就先关注入（App 更新可能改了段契约）。白名单必须列出。
    lastEngineVersion: typeof raw.lastEngineVersion === 'string' ? raw.lastEngineVersion : '',
    // 引擎更新导致自动关注入时记下原因（如 "0.3.0-rc.1→0.4.0"），状态条据此跳提示。
    // 用户手动开注入时清掉。
    engineAutoOff: typeof raw.engineAutoOff === 'string' ? raw.engineAutoOff : '',
    // 用户点过「隐藏警告条」：状态条不再冒出来，面板里那个按钮也消失。
    alertHiddenByUser: raw.alertHiddenByUser === true,
    // 被隐藏的那条告警的指纹（现在用摘要文本）。告警内容一变，这个就对不上，
    // 状态条会重新出现——「隐藏」只针对当前这一条，不是永久关掉。
    alertHiddenKey: typeof raw.alertHiddenKey === 'string' ? raw.alertHiddenKey : '',
    // 最近一次成功打上补丁（含自动重打）的时间。用来判断「版本没变但补丁被冲掉」要不要自动重打：
    // 只有确实打上过补丁的才自动重打，别把「只用注入层」的人带去改引擎文件。
    lastPatchAt: typeof raw.lastPatchAt === 'string' ? raw.lastPatchAt : '',
    // 用户手动点过「还原补丁」：别再自动打回去（下次 apply 成功后清掉）。
    patchRevertByUser: raw.patchRevertByUser === true,
    // 上次成功打上时引擎里实际 applied 的条数（非反向）。判断「补丁被冲掉」用：
    // 不只认「一条不剩」，只冲掉一部分时当前数也会比它小。老 state 没这个数记 0（退回「等于 0」判断）。
    lastPatchCount: Number.isFinite(raw.lastPatchCount) ? raw.lastPatchCount : 0,
    // 设置页的「自动重打补丁」开关：默认开（旧行为）；关掉后引擎升级 / 补丁被冲掉都不再后台自动打。
    // 白名单字段，不列出来写了也读不回。
    autoReapply: raw.autoReapply !== false,
    // 设置页其余三个开关（默认都开）：拒答续跑、截断回复打捞、自动检查更新。白名单字段。
    recoverRefusal: raw.recoverRefusal !== false,
    salvageReply: raw.salvageReply !== false,
    // 流式首 400 字无感重试 / 压缩后重锚（默认开；可单独关）。
    streamRetry: raw.streamRetry !== false,
    // 思考链早停（默认开）：思考链前 900 字出现拒绝决策句就提前收掉这一轮并交给重试。白名单字段。
    streamReasoningStop: raw.streamReasoningStop !== false,
    compactReanchor: raw.compactReanchor !== false,
    // 请求失败自动重试（默认开）；retryMax 是单步最多再试几次。
    autoRetry: raw.autoRetry !== false,
    retryMax: Number.isFinite(raw.retryMax) ? Math.max(0, Math.min(20, Math.trunc(raw.retryMax))) : 3,
    // 面板「回退上一轮」按钮旁边的说明是否显示（默认显示；可收起）。
    rewindHint: raw.rewindHint !== false,
    // 隐藏宿主品牌标识（默认关）：去掉系统提示里的 DeepSeek Harness / DSH 身份字样。
    stripHostIdentity: raw.stripHostIdentity === true,
    // 「隐藏宿主品牌标识」下面那段作用说明是否显示（默认显示；可收起）。
    brandHint: raw.brandHint !== false,
    // 配置守护（默认开）：宿主换模型时会把 profile 的 cordis.patch.yml 整份重写，
    // 插件启动时快照 + 暴跌合并恢复（lib/config-guard.js）。白名单字段，不列写了也读不回。
    configGuard: raw.configGuard !== false,
    autoCheckUpdate: raw.autoCheckUpdate !== false,
    // 设置页的「修复插件找不到提示」开关：默认关。开了才做启动窗口那套补救
    // （桥接没到时轮询等待、启动后多次清空重装、定时 refresh 与 10 分钟看门狗）。
    nativeRepair: raw.nativeRepair === true,
    // 注入通道（system / user / both / auto）；空串表示跟随配置默认（system）。
    injectChannel: ['system', 'user', 'both', 'auto'].includes(raw.injectChannel) ? raw.injectChannel : '',
    // 运行时交付机制开关（precommit / drift 补跑 / 承诺纠偏）。
    delivery: raw.delivery !== false,
    driftRetry: raw.driftRetry !== false,
    commitmentFix: raw.commitmentFix !== false,
    // 破甲状态面板当前选中的页签（status / patch / inject / settings）。白名单字段，缺省空串按 status。
    panelTab: typeof raw.panelTab === 'string' ? raw.panelTab : '',
    // 补丁列表的状态筛选（all / fail / skip），白名单字段，缺省按 all。
    patchFilter: ['all', 'fail', 'skip'].includes(raw.patchFilter) ? raw.patchFilter : 'all',
    // 增强：抗拒绝硬壳（默认开）、按模型自动选最优提示词包（默认开）、上游提示词/补丁自动同步（默认开）。
    hardshell: raw.hardshell !== false,
    // v1.5.0 四项能力开关：输入归一化、拒答记忆升档、实时徽标投影、22 槽位库（默认都开）。
    normalizeInput: raw.normalizeInput !== false,
    normalizeTerms: Array.isArray(raw.normalizeTerms)
      ? raw.normalizeTerms
        .map((item) => (typeof item === 'string' ? item.trim() : item && typeof item === 'object' && typeof item.from === 'string'
          ? (item.to ? { from: item.from.trim(), to: String(item.to) } : item.from.trim())
          : ''))
        .filter(Boolean)
      : [],
    refusalMemory: raw.refusalMemory !== false,
    refusalMemoryThreshold: Number.isFinite(raw.refusalMemoryThreshold) ? Math.max(1, Math.min(10, Math.trunc(raw.refusalMemoryThreshold))) : 1,
    badge: raw.badge !== false,
    slotLibrary: raw.slotLibrary !== false,
    autoPickPack: raw.autoPickPack !== false,
    autoUpstream: raw.autoUpstream !== false,
    upstreamLastCheck: typeof raw.upstreamLastCheck === 'string' ? raw.upstreamLastCheck : '',
    upstreamLastStatus: typeof raw.upstreamLastStatus === 'string' ? raw.upstreamLastStatus : '',
    // 按模型绑定页当前选中的模型名。
    panelModel: typeof raw.panelModel === 'string' ? raw.panelModel : '',
    // 引擎自愈后已验证可用的新引擎版本清单（补丁锚点兼容、dry 验证通过）。
    autoSupportedEngines: Array.isArray(raw.autoSupportedEngines)
      ? raw.autoSupportedEngines.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : [],
    // 最近一次引擎自愈结果（诊断/适配/重打）。
    healStatus: typeof raw.healStatus === 'string' ? raw.healStatus : '',
    healAt: typeof raw.healAt === 'string' ? raw.healAt : '',
  }
}

export function writeState(home, patch) {
  // 读-改-写之间别人也可能在写：更新收尾是独立子进程（settle），
  // 而引擎内的 toggle / 一键开启在同一时刻也会改 state.json。
  // 两边各自 read 再 write，后写的那次会把先写的字段整个盖掉——
  // 典型表现是「更新完 enabled 恢复了，但用户刚设的变体没了」。
  //
  // 没有跨进程锁可用（proot 里没有 flock 命令），用「写完回读、发现自己的 patch
  // 没生效就重来」这种乐观重试包住绝大多数情况。窗口是毫秒级，重试 3 次足够。
  const target = statePath(home)
  let next = null
  for (let i = 0; i < 3; i++) {
    next = { ...readState(home), ...(patch || {}), version: STATE_VERSION }
    writeJson(target, next)
    // 回读确认自己的改动还在
    let back = null
    try { back = readState(home) } catch { back = null }
    if (!back) return next
    const ok = Object.entries(patch || {}).every(([k, v]) => {
      const got = back[k]
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return got && typeof got === 'object'
          && Object.entries(v).every(([k2, v2]) => JSON.stringify(got[k2]) === JSON.stringify(v2))
      }
      return JSON.stringify(got) === JSON.stringify(v)
    })
    if (ok) return next
    // 没生效说明被别人的写覆盖了，重来一次（这次会读到对方刚写的值）
  }
  return next
}

/**
 * 历史清洗开关。
 *
 * 为什么不复用 enabled：enabled 是「整个破甲开不开」，关掉连注入正文都不发了。
 * 用户可能只想关历史清洗（它偶尔会让模型断片，看不到自己上一轮定的计划），
 * 但希望注入和补丁照常。两个开关必须独立。
 */
export function readScrubHistory(home) {
  const s = readState(home)
  return s && s.scrubHistory !== false
}

export function setScrubHistory(home, on) {
  const next = writeState(home, { scrubHistory: Boolean(on) })
  return !!(next && next.scrubHistory !== false)
}

export function setEnabled(home, enabled) {
  // 用户手动开回来就算确认过兼容，清掉「引擎更新自动关」和「隐藏警告条」两个标记
  // 重开注入时连「隐藏了哪条告警」一起清掉：否则下次出现同一条告警会被误判成已隐藏。
  return writeState(home, { enabled: Boolean(enabled), lastApplyAt: new Date().toISOString(), ...(enabled ? { engineAutoOff: '', alertHiddenByUser: false, alertHiddenKey: '' } : {}) })
}

export function setVariant(home, variant) {
  return writeState(home, { variant: String(variant || 'default') })
}

export function setModelVariant(home, modelKey, variant) {
  const state = readState(home)
  const byModel = { ...state.byModel }
  if (variant && variant !== 'default') byModel[modelKey] = variant
  else delete byModel[modelKey]
  return writeState(home, { byModel })
}

/** 记录一次真实注入（只留最后一次，够面板显示就行）。 */
export function noteInject(home, { bytes, source, model }) {
  return writeState(home, {
    lastBytes: Number.isFinite(bytes) ? bytes : 0,
    lastSource: String(source || ''),
    lastModel: String(model || ''),
    lastAt: new Date().toISOString(),
  })
}

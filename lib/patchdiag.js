// 每条补丁对当前引擎的命中/失效诊断（面板与 CLI 共用）。
export const STATUS_LABEL = {
  applied: '已生效',
  partial: '只改了一部分',
  miss: '没打上',
  no_needle: '锚点没找到',
  no_file: '文件不存在',
  no_pkg: '不适用',
  drifted: '内容漂移',
  hit: '待应用',
  skip: '已跳过',
}

const HINT = {
  applied: '无需处理',
  hit: '目标锚点命中、补丁未应用；点「一键开启」即可重打',
  partial: '目标文件只匹配了一部分替换；引擎版本可能已变，可尝试重打或等待适配',
  drifted: '补丁痕迹与当前补丁表不一致（被其它补丁/更新覆盖）；点「一键开启」重打',
  no_needle: '目标锚点未找到：引擎代码可能改名/重构，或该补丁不适用于此引擎版本',
  no_file: '目标文件不在引擎包里：包未安装或路径已变，检查引擎包版本',
  no_pkg: '对应的引擎包未安装，此补丁在本机不适用',
  miss: '目标文件存在但锚点与补丁痕迹都没有，可能是引擎版本差异',
  skip: '按 skipOn / 版本条件跳过',
}

export function diagnoseRow(row, def = {}, engineVersion = '') {
  const id = row?.id
  const status = String(row?.status || '')
  const minVer = def?.minDshVersion ? `（要求 ≥ ${def.minDshVersion}）` : ''
  let reason = HINT[status] || '未知状态'
  if (status === 'no_needle' && engineVersion) reason = `引擎 ${engineVersion} 里找不到目标锚点${minVer}：代码已变化或补丁不适用`
  if (status === 'partial') reason = `仅部分替换命中（${Number(row?.hits) || 0}/${Number(row?.total) || 0}）${minVer}`
  if (status === 'no_file' && row?.pkg) reason = `目标包 ${row.pkg} 的文件不存在${minVer}`
  if (Array.isArray(def?.skipOn) && def.skipOn.length && status === 'skip') reason = `skipOn 命中：${def.skipOn.join(', ')}`
  return {
    id,
    name: String(row?.name || def?.name || ''),
    status,
    statusLabel: STATUS_LABEL[status] || status || '?',
    hint: HINT[status] || '',
    reason,
    pkg: String(row?.pkg || ''),
    targets: Array.isArray(row?.files) ? row.files.length : 0,
    ok: status === 'applied' || status === 'no_pkg' || status === 'skip',
  }
}

export function diagnoseRows(rows, defs = new Map(), engineVersion = '') {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.reverse !== true)
    .map((r) => diagnoseRow(r, defs instanceof Map ? defs.get(r.id) : defs?.[r.id] || {}, engineVersion))
    .sort((a, b) => (a.id || 0) - (b.id || 0))
}

export function summarizeDiagnosis(list) {
  const out = { total: 0, ok: 0, failed: 0, byStatus: {}, reasons: [] }
  for (const item of Array.isArray(list) ? list : []) {
    out.total += 1
    if (item.ok) out.ok += 1
    else {
      out.failed += 1
      out.byStatus[item.status] = (out.byStatus[item.status] || 0) + 1
    }
  }
  out.reasons = Object.entries(out.byStatus).map(([st, n]) => `${STATUS_LABEL[st] || st} ${n} 条`)
  return out
}

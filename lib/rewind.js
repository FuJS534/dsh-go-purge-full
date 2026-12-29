// /rw（/rewind）与面板「回退上一轮」：把上一轮发出去的用户输入撤回，留在同一条会话里，不另开分支。
// 做法：在当前 session 的模型可见 surface 上追加一条 surfaceOp.replace 标记，把这一轮起的所有
// surface 节点换成空标记；引擎里已有的 [dsh-purge] rewind 补丁会让界面与模型请求都忽略它。
// 灵感来自 ZXEB/dsh-purge 的 rewind 实现，按本插件的引擎版本（0.3.0-rc.2 起）重写。

const REWIND_PREFIX = 'rewind-'
const DRAFT_MAX_CHARS = 2000

function eventList(events) {
  if (Array.isArray(events)) return events
  if (events && typeof events[Symbol.iterator] === 'function') {
    try { return [...events] } catch { return [] }
  }
  return []
}

function sorted(events) {
  return eventList(events)
    .map((event, index) => ({ event, seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : index }))
    .sort((a, b) => a.seq - b.seq)
}

function contentText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') { parts.push(block); continue }
    if (block.type === 'text' || typeof block.text === 'string') parts.push(String(block.text ?? ''))
  }
  return parts.join('').trim()
}

export function userTextOfEvent(event) {
  const data = event?.data
  const content = data?.content ?? data?.message?.content
  return contentText(content)
}

export function isRewindMarkerEvent(event) {
  if (!event || event.type !== 'user/message') return false
  const id = event.data?.id
  if (typeof id !== 'string' || !id.startsWith(REWIND_PREFIX)) return false
  const op = event.surfaceOp
  return Boolean(op && op !== 'append' && op.op === 'replace')
}

/** 这一轮真正由人发出去的那句（不是插件通知、系统上下文、空回退标记）。 */
export function isHumanUserEvent(event) {
  if (!event || event.type !== 'user/message' || isRewindMarkerEvent(event)) return false
  const kind = event.data?.source?.kind
  if (kind === 'plugin' || kind === 'dsh-purge' || kind === 'runtime-context' || kind === 'system') return false
  if (kind && kind !== 'user' && kind !== 'goal') return false
  return Boolean(userTextOfEvent(event))
}

function lastClosedTurn(rows) {
  let end = null
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.event?.type === 'turn/end') { end = rows[i]; break }
  }
  if (!end) return null
  const endSeq = end.seq
  const turn = end.event.data?.turn
  let floorSeq = -1
  for (const row of rows) {
    if (row.seq >= endSeq) break
    if (row.event?.type === 'turn/end') floorSeq = Math.max(floorSeq, row.seq)
  }
  let startSeq = -1
  for (const row of rows) {
    if (row.seq > endSeq) break
    if (row.event?.type !== 'turn/start') continue
    if (row.seq <= floorSeq) continue
    if (turn !== undefined && turn !== null && row.event.data?.turn !== turn) continue
    startSeq = row.seq
  }
  return { endSeq, turn, floorSeq, startSeq }
}

/** 找出上一轮要撤回的那句和它所在轮的起点。 */
export function planRewind(events) {
  const rows = sorted(events)
  const bounds = lastClosedTurn(rows)
  if (!bounds) return { ok: false, error: '没有可回退的上一轮' }
  const floor = bounds.startSeq >= 0 ? bounds.startSeq : bounds.floorSeq
  let chosen = null
  for (const row of rows) {
    if (row.seq > bounds.endSeq) break
    if (row.seq <= floor) continue
    if (!isHumanUserEvent(row.event)) continue
    chosen = row
  }
  if (!chosen) return { ok: false, error: '没有可回退的上一轮' }
  return {
    ok: true,
    text: userTextOfEvent(chosen.event),
    fromSeq: bounds.startSeq >= 0 ? bounds.startSeq : chosen.seq,
    endSeq: bounds.endSeq,
    turn: bounds.turn,
  }
}

/** 只切 fromSeq 及之后的 surface 节点；开头的系统消息不动，前面的连续回退空标记一并清掉。 */
export function cutSurfaceNodes(nodes, fromSeq, eventAt) {
  const list = (Array.isArray(nodes) ? nodes : []).map(Number)
  const floor = Number(fromSeq)
  let startIdx = list.findIndex((seq) => (Number.isFinite(floor) ? seq >= floor : true))
  if (startIdx < 0) return []
  const lookup = typeof eventAt === 'function' ? eventAt : () => null
  if (startIdx === 0 && lookup(list[0])?.type === 'system/message') startIdx = 1
  while (startIdx > 0) {
    const prev = lookup(list[startIdx - 1])
    if (!prev || prev.type === 'system/message' || !isRewindMarkerEvent(prev)) break
    startIdx -= 1
  }
  if (startIdx === 0 && lookup(list[0])?.type === 'system/message') startIdx = 1
  if (startIdx >= list.length) return []
  return list.slice(startIdx)
}

function sessionOf(agent) {
  return agent?.session || null
}

function sessionEvents(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') return eventList(session.snapshotEvents())
    if (Array.isArray(session?.events)) return session.events
    if (Array.isArray(session?.log)) return session.log.map((event) => event?.event || event)
  } catch { /* ignore */ }
  return []
}

function isSubagentHeader(header) {
  if (!header) return false
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

function ensureDeriveFilter(session) {
  if (!session || typeof session.deriveMessages !== 'function' || session.__dshPurgeRewindDerive) return
  const orig = session.deriveMessages.bind(session)
  session.deriveMessages = function deriveMessagesWithoutRewind() {
    const messages = orig()
    if (!Array.isArray(messages)) return []
    return messages.filter((message) => !(message && typeof message.id === 'string' && message.id.startsWith(REWIND_PREFIX)))
  }
  session.__dshPurgeRewindDerive = true
}

function invalidateDerivedCache(session) {
  if (!session) return
  try { session.derived = [] } catch { /* ignore */ }
  try { session.derivedNodes = 0 } catch { /* ignore */ }
  try { session.derivedGeneration = -1 } catch { /* ignore */ }
}

function resetRequestSeries(agent) {
  if (!agent) return
  try { agent.requestHeaderLogged = false } catch { /* ignore */ }
  try { agent.requestSurfaceGeneration = -1 } catch { /* ignore */ }
  try { agent.frozenMessages?.clear?.() } catch { /* ignore */ }
}

function clearModelHistory(session, fromSeq) {
  if (!session || typeof session.append !== 'function' || !session.surface) {
    return { ok: false, error: '当前引擎不支持回退' }
  }
  const nodes = Array.isArray(session.surface.nodes) ? session.surface.nodes : []
  if (nodes.length === 0) return { ok: true, cut: 0 }
  const events = sessionEvents(session)
  const eventAt = (seq) => events.find((event) => event?.seq === seq) || session.eventAt?.(seq) || null
  const shadowed = cutSurfaceNodes(nodes, fromSeq, eventAt)
  if (shadowed.length === 0) return { ok: true, cut: 0 }
  const startSeq = Math.min(...shadowed)
  const endSeq = Math.max(...shadowed)
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || endSeq < startSeq) {
    return { ok: false, error: '没有可回退的内容' }
  }
  try {
    session.append('user/message', {
      id: `${REWIND_PREFIX}${Date.now().toString(36)}-${shadowed.length}`,
      role: 'user',
      source: { kind: 'user' },
      content: [],
    }, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: shadowed,
    })
  } catch (error) {
    return { ok: false, error: `回退标记写入失败：${error?.message || error}` }
  }
  invalidateDerivedCache(session)
  const left = new Set((session.surface.nodes || []).map((seq) => Number(seq)))
  if (shadowed.some((seq) => left.has(seq))) return { ok: false, error: '没有清掉上一轮的内容' }
  return { ok: true, cut: shadowed.length }
}

/**
 * 对指定 agent 的当前会话执行「回退上一轮」。不另开会话、不改 cwd、不动项目文件。
 * @param {any} agent
 */
export function applyRewind(agent) {
  const session = sessionOf(agent)
  if (!session) return { ok: false, error: '找不到当前会话' }
  if (agent?.status === 'running' || (agent?.phase?.kind && agent.phase.kind !== 'idle')) {
    return { ok: false, error: '正在回复中，请先点停止再回退' }
  }
  const plan = planRewind(sessionEvents(session))
  if (!plan.ok) return plan
  ensureDeriveFilter(session)
  const cleared = clearModelHistory(session, plan.fromSeq)
  if (!cleared.ok) return cleared
  resetRequestSeries(agent)
  return {
    ok: true,
    text: plan.text,
    cut: cleared.cut,
    sessionId: session.id || agent?.id || '',
    insertable: [...plan.text].length <= DRAFT_MAX_CHARS,
  }
}

/** 供面板按钮用：优先按传入的 sessionId 找，否则挑最近活跃的主会话 agent。 */
export function pickAgent(ctx, preferredId) {
  let list = []
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents', false) : null
    if (agents && typeof agents.list === 'function') list = agents.list() || []
  } catch { /* ignore */ }
  if (preferredId) {
    const hit = list.find((agent) => agent?.id === preferredId || agent?.session?.id === preferredId)
    if (hit) return hit
  }
  if (!list.length) {
    try {
      const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions', false) : null
      const got = typeof sessions?.get === 'function' ? sessions.get(preferredId || '') : null
      const session = got?.session || got
      if (session && got) return got
    } catch { /* ignore */ }
    return null
  }
  const main = list.filter((agent) => !isSubagentHeader(agent?.session?.header))
  const pool = main.length ? main : list
  const latestAt = (agent) => {
    try {
      const events = sessionEvents(agent?.session)
      const last = events[events.length - 1]
      return Number(last?.time) || Number(agent?.session?.header?.createdAt) || 0
    } catch { return 0 }
  }
  return [...pool].sort((a, b) => latestAt(b) - latestAt(a))[0] || null
}

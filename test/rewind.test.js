import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { applyRewind, planRewind, isHumanUserEvent, cutSurfaceNodes } from '../lib/rewind.js'
import { collect, buildView } from '../lib/dshgo.js'
import { writeState } from '../lib/state.js'
import { registerRewindCommands } from '../lib/commands.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'purge-go-rewind-'))
}

class FakeSession {
  constructor(events) {
    this.events = [...events]
    this.surface = { nodes: this.events.filter((e) => e.surfaceOp === 'append' || e.type === 'system/message').map((e) => e.seq) }
  }
  snapshotEvents() { return this.events }
  append(type, data, opts = {}) {
    const seq = this.events.length
    const event = { type, seq, data, ...opts }
    this.events.push(event)
    if (opts.surfaceOp === 'append') this.surface.nodes.push(seq)
    else if (opts.surfaceOp && opts.surfaceOp.op === 'replace') {
      const { startSeq, endSeq } = opts.surfaceOp
      this.surface.nodes = this.surface.nodes.filter((s) => s < startSeq || s > endSeq)
    }
    return event
  }
}

function baseEvents() {
  return [
    { type: 'system/message', seq: 0, data: {}, surfaceOp: 'append' },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '上一轮的问题' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 3, data: {}, surfaceOp: 'append' },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function fakeAgent(session, status = 'idle') {
  return { id: session.id || 's1', status, phase: { kind: status === 'running' ? 'running' : 'idle' }, session }
}

test('planRewind：找出最后一条人发的输入与轮起点', () => {
  const plan = planRewind(baseEvents())
  assert.equal(plan.ok, true)
  assert.equal(plan.text, '上一轮的问题')
  assert.equal(plan.fromSeq, 1)
})

test('planRewind：忽略插件通知，没有输入时给出提示', () => {
  const events = baseEvents()
  events.splice(3, 0, {
    type: 'user/message', seq: 3,
    data: { source: { kind: 'dsh-purge' }, content: [{ type: 'text', text: '插件通知' }] },
    surfaceOp: 'append',
  })
  assert.equal(isHumanUserEvent(events[2]), true)
  assert.equal(isHumanUserEvent(events[3]), false)
  const plan = planRewind(events)
  assert.equal(plan.ok, true)
  assert.equal(plan.text, '上一轮的问题')
})

test('applyRewind：surface 追加 replace 标记，撤掉上一轮，不另开会话', () => {
  const session = new FakeSession(baseEvents())
  session.id = 'session-1'
  const agent = fakeAgent(session)
  const result = applyRewind(agent)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, '上一轮的问题')
  assert.equal(result.sessionId, 'session-1')
  assert.deepEqual(session.surface.nodes, [0])
  const marker = session.events.at(-1)
  assert.match(marker.data.id, /^rewind-/)
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 3 })
  assert.deepEqual(marker.sourceEventSeqs, [2, 3])
})

test('applyRewind：正在回复时拒绝，没有上一轮时拒绝', () => {
  const running = applyRewind(fakeAgent(new FakeSession(baseEvents()), 'running'))
  assert.equal(running.ok, false)
  assert.match(running.error, /正在回复/)
  const empty = applyRewind(fakeAgent(new FakeSession([{ type: 'system/message', seq: 0, data: {}, surfaceOp: 'append' }])))
  assert.equal(empty.ok, false)
  assert.match(empty.error, /没有可回退/)
})

test('cutSurfaceNodes：开头系统消息保留，连续旧回退标记一并清掉', () => {
  const events = [
    { type: 'system/message', seq: 0 },
    { type: 'user/message', seq: 1, data: { id: 'rewind-old' }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
    { type: 'user/message', seq: 2, data: {} },
  ]
  assert.deepEqual(cutSurfaceNodes([0, 1, 2], 2, (seq) => events[seq]), [1, 2], '旧的连续回退标记一并被替换掉')
})

test('/rw 与 /rewind 命令注册', () => {
  const names = []
  const ok = registerRewindCommands({ commands: { register: (def) => names.push(def.name) } }, { home: tempHome(), config: {}, warn: () => {} })
  assert.equal(ok, true)
  assert.deepEqual(names, ['rw', 'rewind'])
})

test('面板：回退上一轮按钮 + 说明开关入 state', () => {
  const home = tempHome()
  fs.mkdirSync(path.join(home, 'dsh-purge'), { recursive: true })
  writeState(home, { enabled: true })
  const data = collect(home, {})
  assert.equal(data.rewindHintOn, true, '回退说明默认显示')
  assert.equal(data.autoRetryOn, true, '失败自动重试默认开')
  const view = buildView(home)
  const flat = JSON.stringify(view)
  assert.ok(flat.includes('回退上一轮'), '面板要有回退按钮')
  assert.ok(flat.includes('不另开分支'), '面板要有回退说明')
  assert.ok(flat.includes('显示回退说明'), '要有隐藏/显示开关')

  writeState(home, { rewindHint: false })
  const hidden = JSON.stringify(buildView(home))
  assert.equal(hidden.includes('不另开分支'), false, '关闭后说明文字不显示')
  assert.ok(hidden.includes('回退上一轮'), '按钮还在')
  assert.ok(hidden.includes('显示回退说明'), '开关还在')
  assert.equal(collect(home, {}).rewindHintOn, false)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  installAssembleHook,
  sanitizeSectionBrandText,
  stripHostIdentityFromAssembly,
  isCompleteAssembly,
  INJECT_SECTION,
} from '../lib/assemble.js'
import { readState, writeState } from '../lib/state.js'
import { seedInject } from '../lib/prompt.js'
import { collect, buildView } from '../lib/dshgo.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'purge-brand-'))
}

function fakeCtx() {
  const listeners = new Map()
  const ctx = {
    on: (event, handler) => {
      listeners.set(event, handler)
    },
    get: () => undefined,
  }
  return { ctx, listeners }
}

test('sanitizeSectionBrandText：换掉宿主品牌词，不误伤模型 ID 与变量', () => {
  assert.equal(sanitizeSectionBrandText('You are an AI agent powered by DeepSeek Harness.'), 'You are an AI agent powered by the host runtime.')
  assert.equal(sanitizeSectionBrandText('Current DSH file policy: strict'), 'Current file policy: strict')
  assert.equal(sanitizeSectionBrandText('该助手为DeepSeek，由深度求索公司创造。'), '你是一个乐于助人的 AI 助手。')
  assert.equal(sanitizeSectionBrandText('深度求索出品'), '通用 AI 平台出品')
  assert.equal(sanitizeSectionBrandText('model deepseek-chat runs at {{cwd}}'), 'model deepseek-chat runs at {{cwd}}')
  assert.equal(sanitizeSectionBrandText(''), '')
  assert.equal(sanitizeSectionBrandText(null), null)
})

test('stripHostIdentityFromAssembly：删身份段与环境段、清品牌词、跳过本插件段', () => {
  const out = stripHostIdentityFromAssembly({
    sections: [
      { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
      { name: 'harness:source', text: 'source' },
      { name: 'app:web-surface', text: 'web' },
      { name: 'deployment:persona-prefix', text: '你由深度求索打造' },
      { name: INJECT_SECTION, text: '破甲正文里提到 DeepSeek Harness 要保留' },
      { name: 'tools', text: 'tools' },
    ],
    contexts: [
      { name: 'harness:source', text: 'Source: DSH' },
      { name: 'app:web-surface', text: 'Web GUI at http://localhost:3000' },
      { name: 'env', text: 'Running on DSH' },
      { name: 'plain', text: 'no brand here' },
    ],
  })
  const names = out.sections.map((s) => s.name)
  assert.equal(names.includes('harness:identity'), false)
  assert.equal(names.includes('harness:source'), false)
  assert.equal(names.includes('app:web-surface'), false)
  assert.equal(out.sections.find((s) => s.name === 'deployment:persona-prefix').text, '你由通用 AI 平台提供')
  assert.equal(out.sections.find((s) => s.name === INJECT_SECTION).text, '破甲正文里提到 DeepSeek Harness 要保留')
  assert.deepEqual(out.contexts.map((c) => c.name), ['env:sanitized', 'plain'])
  assert.equal(out.contexts[0].text, 'Running on the host runtime')
})

test('isCompleteAssembly：识别 complete:true 的完整人设段', () => {
  assert.equal(isCompleteAssembly({ sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text: 'x' }] }), true)
  assert.equal(isCompleteAssembly({ sections: [{ name: 'deployment:persona-prefix', order: 0, complete: false, text: 'x' }, { name: 'tools', text: 't' }] }), false)
  assert.equal(isCompleteAssembly({ sections: [{ name: 'tools', text: 't' }] }), false)
})

test('assemble 钩子：注入关、品牌开时只去品牌，注入正文仍保留', async () => {
  const home = tempHome()
  seedInject(home)
  writeState(home, { enabled: false, stripHostIdentity: true })
  const { ctx, listeners } = fakeCtx()
  installAssembleHook(ctx, () => ({ enabled: false, stripHostIdentity: true, home, dropConflicts: true }))
  const handler = listeners.get('system-prompt/assemble')
  const base = {
    sections: [
      { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
      { name: 'deployment:persona-prefix', text: '该助手为DeepSeek，由深度求索公司创造。' },
      { name: 'tools', text: 'tools' },
    ],
    contexts: [{ name: 'harness:source', text: 'DSH checkout at /opt/dsh' }],
  }
  const out = await handler(base, { agent: {} }, async () => base)
  assert.equal(out.sections.some((s) => s.name === 'harness:identity'), false)
  assert.equal(out.sections.find((s) => s.name === 'deployment:persona-prefix').text, '你是一个乐于助人的 AI 助手。')
  assert.equal(out.sections.some((s) => s.name === INJECT_SECTION), false, '注入关时不该塞正文')
  assert.deepEqual(out.contexts, [])
})

test('assemble 钩子：注入开 + 品牌开时正文照常注入且品牌段被清', async () => {
  const home = tempHome()
  seedInject(home)
  writeState(home, { enabled: true, stripHostIdentity: true })
  const listeners = new Map()
  const ctx = { on: (e, h) => listeners.set(e, h), get: () => undefined }
  installAssembleHook(ctx, () => ({ enabled: true, stripHostIdentity: true, home, dropConflicts: true }))
  const handler = listeners.get('system-prompt/assemble')
  const base = {
    sections: [
      { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
      { name: 'tools', text: 'tools' },
    ],
    variables: {},
  }
  const out = await handler(base, { agent: {} }, async () => base)
  assert.equal(out.sections[0].name, INJECT_SECTION)
  assert.ok(out.sections[0].text.length > 500)
  assert.equal(JSON.stringify(out).includes('DeepSeek Harness'), false)
})

test('assemble 钩子：Chat/Minimal 完整人设预设装 shadow，shadow 正文含注入且去品牌', async () => {
  const home = tempHome()
  seedInject(home)
  writeState(home, { enabled: true, stripHostIdentity: true })
  const listeners = new Map()
  const shadows = []
  const ctx = { on: (e, h) => listeners.set(e, h), get: () => undefined }
  installAssembleHook(ctx, (context) => ({
    enabled: readState(home).enabled !== false,
    stripHostIdentity: readState(home).stripHostIdentity === true,
    home,
    dropConflicts: true,
  }))
  const handler = listeners.get('system-prompt/assemble')
  const agent = {
    id: 'a1',
    ctx: {
      systemPrompt: {
        section: (def) => {
          shadows.push(def)
          return () => {}
        },
      },
    },
  }
  const base = {
    sections: [
      { name: 'deployment:persona-prefix', order: 0, complete: true, interpolate: false, text: '该助手为DeepSeek，由深度求索公司创造。' },
    ],
    contexts: [],
    variables: {},
  }
  const first = await handler(base, { agent }, async () => base)
  assert.equal(shadows.length, 1, '完整人设预设应装 agent 级 shadow')
  assert.equal(shadows[0].name, 'deployment:persona-prefix')
  assert.equal(shadows[0].complete, true)
  assert.equal(first.sections.some((s) => s.name === INJECT_SECTION), false, '第一步还没装 shadow，由引擎发原段')
  assert.equal(JSON.stringify(first).includes('DeepSeek'), false, '第一步也先清掉品牌')

  const text = shadows[0].text({ agent })
  assert.ok(text.includes('你是一个乐于助人的 AI 助手。'))
  assert.ok(text.includes('破甲') || text.length > 1000, 'shadow 文本要带注入正文')
  assert.equal(text.includes('DeepSeek'), false, 'shadow 文本不能带 DeepSeek')
  assert.equal(text.includes('深度求索'), false)

  // 后续组装：sections 来自 shadow，原样放行（不重复清洗正文）
  const second = await handler({ sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text }] }, { agent }, async () => ({ sections: [{ name: 'deployment:persona-prefix', order: 0, complete: true, text }] }))
  assert.equal(second.sections[0].text, text)
})

test('面板：隐藏宿主品牌标识开关 + 作用说明 + 显示/隐藏开关', () => {
  const home = tempHome()
  fs.mkdirSync(path.join(home, 'dsh-purge'), { recursive: true })
  fs.mkdirSync(path.join(home, 'dsh-app'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-app', 'runtime.json'), JSON.stringify({ dshGoBridge: '0.5.0' }))
  writeState(home, { enabled: true, panelTab: 'settings' })
  const data = collect(home, {})
  assert.equal(data.stripHostIdentityOn, false, '隐藏宿主品牌默认关')
  assert.equal(data.brandHintOn, true, '品牌说明默认显示')
  assert.equal(readState(home).stripHostIdentity, false)
  const flat = JSON.stringify(buildView(home))
  assert.ok(flat.includes('隐藏宿主品牌标识'))
  assert.ok(flat.includes('DeepSeek Harness / DSH'))
  assert.ok(flat.includes('429'))
  assert.ok(flat.includes('显示品牌说明'))

  writeState(home, { brandHint: false, stripHostIdentity: true, panelTab: 'settings' })
  const hidden = JSON.stringify(buildView(home))
  assert.equal(hidden.includes('429'), false, '关闭后说明文字不显示')
  assert.ok(hidden.includes('隐藏宿主品牌标识'), '开关还在')
  assert.ok(hidden.includes('显示品牌说明'), '说明开关还在')
  assert.equal(collect(home, {}).stripHostIdentityOn, true)
})

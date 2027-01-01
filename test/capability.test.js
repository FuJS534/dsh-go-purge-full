import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { capabilityProtocolText, OFFICIAL_PROTOCOL } from '../lib/capability.js'

test('能力协议段含按需加载 MCP 条款且关键约束齐全', () => {
  const text = capabilityProtocolText({ enabled: true, home: fs.mkdtempSync(path.join(os.tmpdir(), 'cap-')) })
  const required = [
    '## On-demand MCP tools',
    'Never preload',
    'Check first whether that server is needed at all',
    'Load the minimum',
    'Say why',
    'needs **zero** loaded MCP tools',
  ]
  for (const k of required) assert.ok(text.includes(k), `能力协议缺按需约束: ${k}`)
  assert.ok(text.includes('Capability selection by task (mandatory)'), '原有能力协议不能被覆盖')
})

test('能力协议关闭时返回空串', () => {
  assert.equal(capabilityProtocolText({ enabled: false }), '')
})

test('内置协议不硬绑定具体工具名，避免诱导预加载', () => {
  const bait = ['mcp__rea__load_tools', 'mcp__rea__decompile', 'mcp__rea__analyze_function']
  for (const b of bait) assert.ok(!OFFICIAL_PROTOCOL.includes(b), `不应出现具体工具名: ${b}`)
})

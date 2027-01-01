import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  stripModelPrefix,
  normalizeModelName,
  modelNameVariants,
  matchesModelPatterns,
  findModelBinding,
} from '../lib/model-name.js'
import { resolveInject, writeVariant } from '../lib/prompt.js'
import { recommendPack } from '../lib/modelpack.js'
import { channelForModel } from '../lib/channel.js'

test('剥路由前缀：openrouter/xxx、provider:xxx、custom-xxx/yyy、name@provider', () => {
  assert.equal(stripModelPrefix('openrouter/anthropic/claude-sonnet-4'), 'claude-sonnet-4')
  assert.equal(stripModelPrefix('openai:gpt-4o'), 'gpt-4o')
  assert.equal(stripModelPrefix('custom-abc123/qwen-max'), 'qwen-max')
  assert.equal(stripModelPrefix('deepseek/deepseek-chat'), 'deepseek-chat')
  assert.equal(stripModelPrefix('gpt-4o@openai'), 'gpt-4o')
  assert.equal(stripModelPrefix('deepseek-chat'), 'deepseek-chat')
  assert.equal(stripModelPrefix(''), '')
  assert.equal(normalizeModelName('OpenRouter/Anthropic/Claude-Sonnet-4'), 'claude-sonnet-4')
  assert.deepEqual(modelNameVariants('openrouter/DeepSeek-V4'), ['openrouter/DeepSeek-V4', 'openrouter/deepseek-v4', 'DeepSeek-V4', 'deepseek-v4'])
})

test('skipInjectModels 正则对带前缀模型名也能命中', () => {
  assert.equal(matchesModelPatterns('openrouter/deepseek/deepseek-v4', [/deepseek/i]), true)
  assert.equal(matchesModelPatterns('provider:claude-sonnet-4', [/^claude/]), true)
  assert.equal(matchesModelPatterns('custom-zzz/qwen-max', ['qwen']), true)
  assert.equal(matchesModelPatterns('openrouter/anthropic/claude-sonnet-4', [/deepseek/]), false)
  assert.equal(matchesModelPatterns('', [/deepseek/]), false)
})

test('byModel 绑定：带前缀的模型名按归一化匹配', () => {
  const byModel = { 'claude-sonnet-4': 'four-layer-full' }
  assert.equal(findModelBinding(byModel, 'openrouter/anthropic/claude-sonnet-4').value, 'four-layer-full')
  assert.equal(findModelBinding(byModel, 'Claude-Sonnet-4').value, 'four-layer-full')
  assert.equal(findModelBinding(byModel, 'openai:gpt-4o'), null)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-go-model-'))
  fs.mkdirSync(path.join(home, 'dsh-purge'), { recursive: true })
  writeVariant(home, 'four-layer-full', '按模型绑定的正文')
  const out = resolveInject(home, {
    state: { byModel },
    model: 'openrouter/anthropic/claude-sonnet-4',
  })
  assert.equal(out.source, 'variant:model')
  assert.equal(out.variant, 'four-layer-full')
})

test('模型族判断（自动选包 / 通道）同样先剥前缀', () => {
  assert.equal(recommendPack('openrouter/anthropic/claude-sonnet-4', ['four-layer-full']), 'four-layer-full')
  assert.equal(recommendPack('openrouter/google/gemini-2.5-pro', ['flash1214']), 'flash1214')
  assert.equal(channelForModel('openrouter/deepseek/deepseek-chat', 'auto'), 'system')
  assert.equal(channelForModel('provider:claude-sonnet-4', 'auto'), 'user')
})

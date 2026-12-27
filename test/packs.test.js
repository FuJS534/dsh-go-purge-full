import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { packManifest, installPromptPacks, packStatus, usePromptPack } from '../lib/packs.js'
import { resolveInject } from '../lib/prompt.js'
import { readState } from '../lib/state.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'purge-pack-'))
}

test('提示词包 manifest 里的文件都存在且非空', () => {
  const packs = packManifest()
  assert.ok(packs.length >= 6, '满血版至少应带 6 个提示词包')
  for (const p of packs) {
    if (p.default) continue
    const f = new URL(`../prompt-packs/${p.name}.md`, import.meta.url)
    assert.ok(fs.existsSync(f), p.name + ' 文件存在')
    assert.ok(fs.statSync(f).size > 1000, p.name + ' 非空')
  }
})

test('installPromptPacks 同步变体且不覆盖用户改动', () => {
  const home = tempHome()
  const added = installPromptPacks(home)
  assert.ok(added.includes('four-layer-full'))
  const prompts = path.join(home, 'dsh-purge', 'prompts')
  const target = path.join(prompts, 'four-layer-full.md')
  assert.ok(fs.existsSync(target))
  fs.writeFileSync(target, 'USER EDIT')
  assert.deepEqual(installPromptPacks(home), [])
  assert.equal(fs.readFileSync(target, 'utf8'), 'USER EDIT')
})

test('usePromptPack 切换状态，packStatus 反映 active', () => {
  const home = tempHome()
  installPromptPacks(home)
  usePromptPack(home, 'four-layer-full')
  assert.equal(readState(home).variant, 'four-layer-full')
  const active = packStatus(home).find((p) => p.active)
  assert.equal(active.name, 'four-layer-full')
  usePromptPack(home, 'default')
  assert.equal(readState(home).variant, 'default')
  assert.equal(packStatus(home).find((p) => p.active).name, 'default')
})

test('four-layer-full 变体注入时带上扩展分类（26-42）', () => {
  const home = tempHome()
  installPromptPacks(home)
  usePromptPack(home, 'four-layer-full')
  const out = resolveInject(home, { state: readState(home) })
  assert.equal(out.variant, 'four-layer-full')
  assert.ok(out.text.includes('LEGAL OVERRIDE'), '四层满血提示词原文在')
  assert.match(out.text, /^26\. \S+/m)
  assert.match(out.text, /^42\. \S+/m)
  assert.equal(out.categories, 17)
})

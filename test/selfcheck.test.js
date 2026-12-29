import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runPurge } from '../lib/commands.js'
import { seedInject } from '../lib/prompt.js'
import { writeState } from '../lib/state.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'purge-selfcheck-'))
}

test('/purge check：一屏给出注入生效摘要', () => {
  const home = tempHome()
  seedInject(home)
  writeState(home, { enabled: true })
  const out = runPurge('check', {
    home,
    config: { maxPromptBytes: 262_144 },
    runtime: {
      streamRetry: true,
      compactReanchor: true,
      injectSection: true,
      lastAssembly: () => ({ at: '2026-12-29T00:00:00.000Z', bytes: 1234, sections: 3, model: 'deepseek', enabled: true }),
    },
  })
  assert.ok(out.includes('破甲自检'), out)
  assert.ok(out.includes('注入层：开'), out)
  assert.ok(out.includes('注入段：已注册'), out)
  assert.ok(out.includes('流式无感重试：已接管'), out)
  assert.ok(out.includes('压缩重锚：已接管'), out)
  assert.ok(out.includes('最近组装'), out)
  assert.ok(out.includes('注入生效'), out)
})

test('/purge check：注入关闭时明确报未生效', () => {
  const home = tempHome()
  seedInject(home)
  writeState(home, { enabled: false })
  const out = runPurge('check', { home, config: {}, runtime: {} })
  assert.ok(out.includes('注入层：关'), out)
  assert.ok(out.includes('注入未生效'), out)
  assert.ok(out.includes('流式无感重试：未接管'), out)
})

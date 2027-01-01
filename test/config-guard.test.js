import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { installConfigGuard, guardStatus, readGuardLog, restoreConfigGuard, entryKeys, mergeEntries, guardDir } from '../lib/config-guard.js'

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-go-guard-'))
  fs.mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true })
  fs.mkdirSync(path.join(home, 'dsh-purge'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-purge', 'state.json'), JSON.stringify({ enabled: true }))
  return home
}

const target = (home) => path.join(home, 'profiles', 'web', 'cordis.patch.yml')

// 一份「正常」的 profile：provider 配置 + 审批 + 沙箱 + 当前模型。
const GOOD = `# Your patch layer for this dsh profile
- id: llm-pi-ai
  config:
    providers:
      - id: my-relay
        apiKeyEnv: MY_RELAY_KEY
        baseUrl: https://relay.example/v1
        models:
          - id: deepseek-chat
          - id: my-model-x
- id: sandbox-policy
  config:
    mode: workspace-write
    network: true
- id: approval
  config:
    mode: manual
- id: agent-default-model
  config:
    provider: my-relay
    model: deepseek-chat
`

// 宿主切模型后整份重写出来的样子（只剩模型选择这一条）。
const REWRITTEN = `- id: agent-default-model
  config:
    provider: my-relay
    model: my-model-x
`

const write = (home, text) => fs.writeFileSync(target(home), text)
const read = (home) => fs.readFileSync(target(home), 'utf8')

test('首次启动留快照，内容没变再跑一次是 unchanged', () => {
  const home = tempHome()
  write(home, GOOD)
  const first = installConfigGuard(home)
  assert.equal(first.action, 'first-snapshot')
  assert.equal(fs.readFileSync(target(home), 'utf8'), GOOD, '首次只快照，不动文件')
  const snaps = fs.readdirSync(guardDir(home)).filter((n) => n.endsWith('.yml'))
  assert.equal(snaps.length, 1, '应该留了一份快照')
  assert.equal(installConfigGuard(home).action, 'unchanged', '内容没变什么都不做')
})

test('宿主整份重写：保留新模型，其余 entry 从快照补回', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  write(home, REWRITTEN)
  const r = installConfigGuard(home)
  assert.equal(r.action, 'merged-restore')
  assert.deepEqual(r.kept, ['id:agent-default-model'])
  const back = read(home)
  assert.ok(back.includes('my-model-x'), '用户刚选的新模型要保留：' + back)
  assert.ok(back.includes('id: llm-pi-ai') && back.includes('apiKeyEnv: MY_RELAY_KEY'), 'provider 配置要补回')
  assert.ok(back.includes('id: sandbox-policy') && back.includes('id: approval'), '审批与沙箱要补回')
  assert.equal(back.includes('model: deepseek-chat'), false, '旧模型那一行应被新模型覆盖')
  assert.ok(back.startsWith('# Your patch layer'), '文件头注释保留')
  assert.equal(entryKeys(back).length, 4, '恢复后应有 4 条 entry')
  // 恢复完之后再跑一次不该反复恢复
  assert.equal(installConfigGuard(home).action, 'unchanged')
  const log = readGuardLog(home)
  assert.equal(log.length, 1)
  assert.equal(log[0].action, 'merged-restore')
  assert.equal(log[0].size, Buffer.byteLength(REWRITTEN))
  assert.equal(log[0].after, Buffer.byteLength(back))
})

test('用户自己删内容（缩水但仍留着非模型条目）：只快照，不改回', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  // 用户手删：只留审批与模型，体积缩到原来 20% 左右
  const trimmed = `- id: approval
  config:
    mode: manual
- id: agent-default-model
  config:
    provider: my-relay
    model: deepseek-chat
`
  write(home, trimmed)
  const r = installConfigGuard(home)
  assert.equal(r.action, 'kept-user-edit')
  assert.equal(read(home), trimmed, '用户自己删的不该被改回')
  const log = readGuardLog(home)
  assert.equal(log[log.length - 1].action, 'kept-user-edit')
  // 基线跟着新文件走：再来一次 unchanged，不会每次都重新判
  assert.equal(installConfigGuard(home).action, 'unchanged')
})

test('用户把内容删空成 []：按清空处理，整份恢复', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  write(home, '[]\n')
  const r = installConfigGuard(home)
  assert.equal(r.action, 'full-restore')
  assert.equal(read(home), GOOD)
})

test('重写里多出快照没有的 key：不当机主重写，按用户自己改的办', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  const custom = `- id: agent-default-model
  config:
    provider: my-relay
    model: my-model-x
- id: my-new-thing
  config:
    on: true
`
  write(home, custom)
  const r = installConfigGuard(home)
  assert.equal(r.action, 'kept-user-edit')
  assert.equal(read(home), custom)
})

test('关闭开关后完全不碰文件', () => {
  const home = tempHome()
  fs.writeFileSync(path.join(home, 'dsh-purge', 'state.json'), JSON.stringify({ enabled: true, configGuard: false }))
  write(home, GOOD)
  installConfigGuard(home)
  const r = installConfigGuard(home)
  assert.equal(r.action, 'disabled')
  write(home, REWRITTEN)
  assert.equal(installConfigGuard(home).action, 'disabled')
  assert.equal(read(home), REWRITTEN, '关掉之后不该自动恢复')
  assert.equal(guardStatus(home).enabled, false)
})

test('没有 profile 文件时不报错', () => {
  const home = tempHome()
  const r = installConfigGuard(home)
  assert.equal(r.ok, true)
  assert.equal(r.action, 'no-profile')
})

test('快照最多留 20 份', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  for (let i = 0; i < 25; i += 1) {
    write(home, `${GOOD}# 第 ${i} 次改动\n`)
    installConfigGuard(home)
  }
  const yml = fs.readdirSync(guardDir(home)).filter((n) => n.endsWith('.yml'))
  assert.equal(yml.length, 20, '只留最近 20 份，实际 ' + yml.length)
  assert.equal(guardStatus(home).snapshots, 20)
})

test('手动恢复：把最近一份快照写回去', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  fs.writeFileSync(path.join(home, 'dsh-purge', 'state.json'), JSON.stringify({ enabled: true, configGuard: false }))
  write(home, 'broken: [')
  const r = restoreConfigGuard(home)
  assert.equal(r.ok, true)
  assert.equal(read(home), GOOD)
})

test('mergeEntries：同名替换、新 key 追加、空的小文件返回空串', () => {
  const merged = mergeEntries(GOOD, REWRITTEN + '- id: extra-thing\n  config:\n    a: 1\n')
  assert.ok(merged.includes('model: my-model-x'))
  assert.ok(merged.includes('id: llm-pi-ai'))
  assert.ok(merged.includes('id: extra-thing'), '快照里没有的新条目也要留住')
  assert.equal(mergeEntries(GOOD, '[]\n'), '')
})

test('未闭合的坏文件也按小文件处理：判定是宿主重写时照常合并', () => {
  const home = tempHome()
  write(home, GOOD)
  installConfigGuard(home)
  write(home, '- id: agent-default-model\n  config:\n    model: X\n')
  const r = installConfigGuard(home)
  assert.equal(r.action, 'merged-restore')
  assert.ok(read(home).includes('model: X'))
  assert.ok(read(home).includes('id: sandbox-policy'))
})

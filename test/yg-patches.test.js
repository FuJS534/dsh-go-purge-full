import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { probe, apply, loadPatches } from '../patches/lib/core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TABLE = loadPatches(path.join(HERE, '..', 'patches', 'patches.json'))

function fakeRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-yg-'))
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return root
}

function subset(ids) {
  return TABLE.filter((p) => ids.includes(p.id))
}

test('YG 补丁表结构完整且 id 不重复', () => {
  const ids = TABLE.map((p) => p.id)
  assert.equal(new Set(ids).size, ids.length, 'id 不能重复')
  const patternOk = (x) => {
    const pat = typeof x === 'string' ? x : x && typeof x.source === 'string' ? x.source : ''
    return pat.length > 0
  }
  for (const p of TABLE) {
    assert.ok(p.id > 0 && p.name && p.layer && p.desc, `补丁 ${p.id} 缺少基础字段`)
    if (Array.isArray(p.replacements) && p.replacements.length > 0) {
      let usable = 0
      for (const r of p.replacements) {
        assert.equal(typeof r.replace, 'string', `补丁 ${p.id} 的 replacement 缺少 replace`)
        if (typeof r.pattern === 'string') {
          assert.ok(r.pattern.length > 0, `补丁 ${p.id} 有空字符串 pattern`)
          usable += 1
        } else if (r.pattern && typeof r.pattern.source === 'string' && r.pattern.source.length > 0) {
          usable += 1
        }
      }
      assert.ok(usable > 0, `补丁 ${p.id} 没有可用 pattern`)
      if ([74, 111, 112].includes(p.id)) assert.equal(usable, p.replacements.length, `补丁 ${p.id} 含不可用 pattern`)
    } else if (Array.isArray(p.patterns) && p.patterns.length > 0 && typeof p.replace === 'string') {
      for (const pat of p.patterns) assert.ok(patternOk(pat), `补丁 ${p.id} 有空 pattern`)
    } else {
      assert.fail(`补丁 ${p.id} 没有 replacement`)
    }
  }
  for (const id of [74, 111, 112]) {
    assert.ok(TABLE.some((p) => p.id === id), '缺少移植的补丁 ' + id)
  }
})

test('移植的 YG 补丁能匹配 0.3.0-rc.2 片段、应用成功且幂等', () => {
  const root = fakeRoot({
    'dsh-agent-loop/lib/index.js': [
      'async function preStep() {',
      '\t\tconst claimed = this.inbox.claim(target, position.turn);',
      '\t\tconst selection = this.model.current();',
      '\t\tconst assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection });',
      '\t\treturn assembly;',
      '}',
    ].join('\n'),
    'dsh-experimental-inspector/lib/client.js':
      'class C { setState(topic,payload,monotonicMs){const record=this.record(topic,payload,monotonicMs);const previous=this.state.get(topic);this.state.set(topic,record);if(!this.stateFits()){if(previous===void 0)this.state.delete(topic);else this.state.set(topic,previous);throw new Error(`inspector: source state exceeds the source-frame byte limit`)}this.enqueue(record)} }\n',
    'dsh-desktop-shell/lib/index.js':
      'const args = ["--expose-internals", "app.js"];\n',
  })
  const patches = subset([74, 111, 112])
  const before = probe(root, patches)
  assert.deepEqual(before.map((r) => r.status), ['hit', 'hit', 'hit'])
  const first = apply(root, { patches, backupDir: path.join(root, 'backup-1') })
  assert.equal(first.failed, 0)
  assert.equal(first.applied, 3)
  assert.deepEqual(probe(root, patches).map((r) => r.status), ['applied', 'applied', 'applied'])
  assert.ok(fs.readFileSync(path.join(root, 'dsh-agent-loop/lib/index.js'), 'utf8').includes('__dshPurgePrepareAssemble'))
  assert.ok(fs.readFileSync(path.join(root, 'dsh-experimental-inspector/lib/client.js'), 'utf8').includes('discard oversized Cordis tree'))
  assert.ok(fs.readFileSync(path.join(root, 'dsh-desktop-shell/lib/index.js'), 'utf8').includes('--max-http-header-size=262144'))
  const second = apply(root, { patches, backupDir: path.join(root, 'backup-2') })
  assert.equal(second.applied, 0)
  assert.ok(second.logs.includes('nothing to apply'))
})

test('steering 迁移：原生 rc.2 及旧版残留写法都会被恢复', () => {
  const native = fakeRoot({
    'dsh-api-session-controller/lib/index.js': [
      'async function updateQueue(agent, target, request) {',
      '\tswitch (request.action.kind) {',
      '\t\tcase "steer":',
      '\t\t\tagent.inbox.remove(request.itemId);',
      '\t\t\tagent.steer(message);',
      '\t\t\tbreak;',
      '\t}',
      '}',
      'function deliver(request, agent, message) {',
      '\t\t\t\t\tif (request.mode === "steer") agent.steer(message);',
      '\t\t\t\t\telse agent.followup(message);',
      '}',
    ].join('\n'),
    'dsh-agent-loop/lib/index.js': [
      'class A {',
      '\tsteer(input) {',
      '\t\tthis.send(input, "next-step", true);',
      '\t}',
      '}',
    ].join('\n'),
  })
  const patches = subset([85, 86])
  assert.deepEqual(probe(native, patches).map((r) => r.status), ['hit', 'hit'])
  const applied = apply(native, { patches, backupDir: path.join(native, 'backup') })
  assert.equal(applied.failed, 0)
  assert.deepEqual(probe(native, patches).map((r) => r.status), ['applied', 'applied'])

  const legacy = fakeRoot({
    'dsh-api-session-controller/lib/index.js': [
      'function steerReq(request, target, agent, message) {',
      '\t\tif (request.action.kind === "steer" && (target !== "next-turn" || agent.status !== "running")) {',
      '\t\t\t// [dsh-purge] steer degrades to followup instead of failing',
      '\t\t\tagent.inbox.remove(request.itemId);',
      '\t\t\tagent.followup(message);',
      '\t\t\treturn { accepted: true, degraded: "followup" };',
      '\t\t}',
      '}',
      'function queueReq(request, agent, message) {',
      '\tswitch (request.action.kind) {',
      '\t\t\tcase "steer":',
      '\t\t\t\tthis.ctx.get("sessionPersistence")?.dshGoDeletion?.assertAdmit(agent.id);',
      '\t\t\t\tagent.inbox.remove(request.itemId);',
      '\t\t\t\tagent.followup(message); // [dsh-purge-86] queue steer → next-turn',
      '\t\t\t\tbreak;',
      '\t}',
      '}',
    ].join('\n'),
  })
  const p86 = subset([86])
  assert.equal(probe(legacy, p86)[0].status, 'hit')
  const migrated = apply(legacy, { patches: p86, backupDir: path.join(legacy, 'backup') })
  assert.equal(migrated.failed, 0)
  assert.equal(probe(legacy, p86)[0].status, 'applied')
  const text = fs.readFileSync(path.join(legacy, 'dsh-api-session-controller/lib/index.js'), 'utf8')
  assert.ok(text.includes('session/steer-unavailable'))
  assert.ok(text.includes('agent.steer(message); // [dsh-purge-86] queue steer stays steer'))
})

test('#74 手机端写法变体：缩进/CRLF/变量名不同、没有 claim 行也能命中且只插一次', () => {
  const p74 = subset([74])
  const fixtures = [
    // 手机 /opt/dsh 常见差异：4 空格缩进 + CRLF + claim 变量名不同 + await
    [
      'class Loop {',
      '    async preStep(target, position) {',
      '        const taken = await this.inbox.claim(target, position.turn);',
      '        const selection = await this.model.current();',
      '        const assembly = await this.loopCtx.systemPrompt.assemble({ modelSelection: selection });',
      '        return assembly;',
      '    }',
      '}',
    ].join('\r\n'),
    // 更老的形态：preStep 里没有 this.inbox.claim 行，只剩方法头可锚
    [
      'class Loop {',
      '  async preStep(target, position) {',
      '    const selection = this.model.current();',
      '    const assembly = await this.loopCtx.systemPrompt.assemble(assembleContextFor(this, signal));',
      '    return assembly;',
      '  }',
      '}',
    ].join('\n'),
  ]
  for (const src of fixtures) {
    const root = fakeRoot({ 'dsh-agent-loop/lib/index.js': src })
    const before = probe(root, p74)
    assert.equal(before[0].status, 'hit', '手机变体应能命中：' + before[0].status)
    const first = apply(root, { patches: p74, backupDir: path.join(root, 'backup-1') })
    assert.equal(first.failed, 0)
    assert.equal(first.applied, 1)
    assert.equal(probe(root, p74)[0].status, 'applied')
    const text = fs.readFileSync(path.join(root, 'dsh-agent-loop/lib/index.js'), 'utf8')
    const occurrences = text.split('__dshPurgePrepareAssemble').length - 1
    assert.equal(occurrences, 1, '两条锚点同时命中时只能插入一次')
    assert.ok(text.includes('[dsh-purge] prepare assemble before this step'))
    const second = apply(root, { patches: p74, backupDir: path.join(root, 'backup-2') })
    assert.equal(second.applied, 0)
    assert.ok(second.logs.includes('nothing to apply'))
  }
})

test('#74 打不上时（两种锚点都对不上）不算待处理，不触发「有 N 条补丁需要处理」', async () => {
  const { patchAdvice } = await import('../lib/tools.js')
  assert.ok(patchAdvice({ id: 74, status: 'miss' }).includes('不用管'))
})

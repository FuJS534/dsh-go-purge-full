import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  installVersion, rollbackVersion, listVersions, pruneVersions, migrateLegacy,
  currentDir, versionsRoot, readBuildInfo, currentVersionOf, pointCurrent,
} from '../lib/versions.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function tempDir(prefix = 'purge-go-ver-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 造一个「像插件仓库」的目录（只要 package.json + lib 就够 installVersion 验收）。 */
function fakeRepo(version) {
  const dir = tempDir('purge-go-src-')
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-go-purge-full', version }))
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), `export const v = ${JSON.stringify(version)}\n`)
  fs.writeFileSync(path.join(dir, 'install.sh'), '#!/bin/sh\necho fake\n')
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), `# ${version}\n`)
  return dir
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

test('装进版本容器：实体落 versions/<版本>，current 是软链，写 BUILDINFO', () => {
  const home = tempDir()
  const src = fakeRepo('1.2.3')
  const r = installVersion(home, src, { keep: 3, source: 'install.sh' })
  assert.equal(r.ok, true, r.error)
  assert.equal(r.version, '1.2.3')
  const dir = path.join(versionsRoot(home), '1.2.3')
  assert.equal(fs.existsSync(path.join(dir, 'package.json')), true)
  const link = currentDir(home)
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'current 必须是软链')
  assert.equal(fs.realpathSync(link), fs.realpathSync(dir), '软链要指向这一版')
  assert.equal(currentVersionOf(home), '1.2.3')
  const info = readBuildInfo(dir)
  assert.equal(info.version, '1.2.3')
  assert.equal(info.source, 'install.sh')
  assert.equal(info.installerBytes, fs.statSync(path.join(src, 'install.sh')).size)
  assert.equal(info.installerSha256, sha(path.join(src, 'install.sh')))
  assert.ok(info.builtAt, '要写构建时间')
})

test('装第二版：current 指向新版，旧版原样留着', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  installVersion(home, fakeRepo('1.1.0'))
  assert.equal(currentVersionOf(home), '1.1.0')
  const all = listVersions(home).map((v) => v.version).sort()
  assert.deepEqual(all, ['1.0.0', '1.1.0'])
  assert.equal(listVersions(home).find((v) => v.current).version, '1.1.0')
  assert.equal(fs.existsSync(path.join(versionsRoot(home), '1.0.0', 'lib', 'index.js')), true)
})

test('同版本重装：目录换新、不泄漏临时目录', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  fs.writeFileSync(path.join(versionsRoot(home), '1.0.0', 'stale.txt'), 'old')
  const r = installVersion(home, fakeRepo('1.0.0'))
  assert.equal(r.ok, true)
  const names = fs.readdirSync(versionsRoot(home))
  assert.deepEqual(names, ['1.0.0'], '不该留下 .tmp / .old 残骸：' + names.join(','))
  assert.equal(fs.existsSync(path.join(versionsRoot(home), '1.0.0', 'stale.txt')), false, '旧的残留文件不该跟着留下')
})

test('--keep N：只留最近 N 个（含 current），current 永远保留', () => {
  const home = tempDir()
  for (const v of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) installVersion(home, fakeRepo(v), { keep: 2 })
  const left = listVersions(home).map((v) => v.version).sort()
  assert.equal(left.length, 2, '应只剩 2 个：' + left.join(','))
  assert.ok(left.includes('1.3.0'), 'current 必须在')
  // 先切到旧版再装新版本：被切走的那版如果超了数量也会被清，但 current 不会
  assert.equal(pruneVersions(home, 1).length, 1)
  assert.equal(listVersions(home).length, 1)
})

test('回滚：切软链到旧版本；不存在的版本报错并列出已有版本', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  installVersion(home, fakeRepo('1.1.0'))
  const r = rollbackVersion(home, '1.0.0')
  assert.equal(r.ok, true)
  assert.equal(currentVersionOf(home), '1.0.0')
  assert.equal(fs.realpathSync(currentDir(home)), fs.realpathSync(path.join(versionsRoot(home), '1.0.0')))
  const bad = rollbackVersion(home, '9.9.9')
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.versions.sort(), ['1.0.0', '1.1.0'])
  const evil = rollbackVersion(home, '../etc')
  assert.equal(evil.ok, false, '版本名不许跳出容器目录')
})

test('老布局迁移：原来那个真目录被挪进版本容器', () => {
  const home = tempDir()
  const legacy = currentDir(home)
  fs.mkdirSync(path.join(legacy, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(legacy, 'package.json'), JSON.stringify({ version: '0.9.0' }))
  assert.equal(migrateLegacy(home), '0.9.0')
  assert.equal(fs.existsSync(path.join(versionsRoot(home), '0.9.0', 'package.json')), true)
  // 迁移之后再装新版：软链建立，老版本还在
  const r = installVersion(home, fakeRepo('1.0.0'))
  assert.equal(r.ok, true)
  assert.equal(r.migrated, '', '已经迁过了就不再迁一次')
  assert.equal(fs.lstatSync(legacy).isSymbolicLink(), true)
  assert.equal(listVersions(home).length, 2)
})

test('源目录缺 lib：整批放弃，原来的 current 一点不动', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  const broken = tempDir('purge-go-broken-')
  fs.writeFileSync(path.join(broken, 'package.json'), JSON.stringify({ version: '2.0.0' }))
  const r = installVersion(home, broken)
  assert.equal(r.ok, false)
  assert.equal(currentVersionOf(home), '1.0.0')
  assert.equal(fs.existsSync(path.join(versionsRoot(home), '2.0.0')), false)
  assert.deepEqual(fs.readdirSync(versionsRoot(home)), ['1.0.0'], '不该留临时目录')
})

test('命令行：list / install / rollback 三种子命令', () => {
  const home = tempDir()
  const cli = path.join(ROOT, 'lib', 'versions.js')
  const out = execFileSync(process.execPath, [cli, 'install', home, fakeRepo('3.1.4'), '--keep', '3'], { encoding: 'utf8' })
  assert.ok(out.includes('VERSION=3.1.4'), out)
  assert.ok(out.includes(`VERSION_DIR=${path.join(versionsRoot(home), '3.1.4')}`), out)
  assert.ok(execFileSync(process.execPath, [cli, 'list', home], { encoding: 'utf8' }).includes('* 3.1.4'))
  execFileSync(process.execPath, [cli, 'install', home, fakeRepo('3.2.0')], { encoding: 'utf8' })
  const rb = execFileSync(process.execPath, [cli, 'rollback', home, '3.1.4'], { encoding: 'utf8' })
  assert.ok(rb.includes('VERSION=3.1.4'), rb)
  assert.equal(currentVersionOf(home), '3.1.4')
})

test('install.sh --rollback：切软链并把 profile 重挂到这一版', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  installVersion(home, fakeRepo('1.1.0'))
  // 假 dsh：只把收到的参数记下来，不真去动 profile
  const bin = tempDir('purge-go-bin-')
  const calls = path.join(bin, 'calls.txt')
  fs.writeFileSync(path.join(bin, 'dsh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\nexit 0\n`, { mode: 0o755 })
  const out = execFileSync('sh', [path.join(ROOT, 'install.sh'), '--rollback', '1.0.0'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, PATH: `${bin}:${process.env.PATH}` },
  })
  assert.ok(out.includes('回滚到 1.0.0'), out)
  assert.equal(currentVersionOf(home), '1.0.0')
  const args = fs.readFileSync(calls, 'utf8').trim()
  assert.ok(args.includes('plugin --profile web add'), '要重挂 profile：' + args)
  assert.ok(args.includes(path.join(versionsRoot(home), '1.0.0')), '要让引擎加载回滚后的那一版：' + args)
})

test('install.sh --rollback 不存在的版本：报错退出并列出已有版本', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  let failed = false
  try {
    execFileSync('sh', [path.join(ROOT, 'install.sh'), '--rollback', '8.8.8'], {
      encoding: 'utf8',
      stdio: 'pipe',
      // 不覆盖 PATH：node 在 CI 上不一定在 /usr/bin，换掉了连脚本都跑不起来
      env: { ...process.env, DSH_HOME: home },
    })
  } catch (error) {
    failed = true
    const text = String(error.stderr || '') + String(error.stdout || '')
    assert.ok(text.includes('没有这个版本'), text)
    assert.ok(text.includes('1.0.0'), '要告诉用户现有哪些版本：' + text)
  }
  assert.equal(failed, true, '不存在的版本必须非 0 退出')
  assert.equal(currentVersionOf(home), '1.0.0')
})

test('pointCurrent 能顶掉老布局的真目录', () => {
  const home = tempDir()
  installVersion(home, fakeRepo('1.0.0'))
  const link = currentDir(home)
  fs.rmSync(link, { force: true })
  fs.mkdirSync(path.join(link, 'lib'), { recursive: true })
  pointCurrent(home, '1.0.0')
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
})


test('skills 子目录递归拷贝：skills/library 下的嵌套目录不会被漏装', () => {
  const home = tempDir()
  const src = fakeRepo('1.9.0')
  fs.mkdirSync(path.join(src, 'skills', 'library', 'deep', 'nested'), { recursive: true })
  fs.writeFileSync(path.join(src, 'skills', 'library', 'deep', 'nested', 'SKILL.md'), '# deep skill\n')
  const r = installVersion(home, src, { keep: 3 })
  assert.equal(r.ok, true, r.error)
  const dir = path.join(versionsRoot(home), '1.9.0')
  assert.equal(
    fs.existsSync(path.join(dir, 'skills', 'library', 'deep', 'nested', 'SKILL.md')),
    true,
    '嵌套在 skills/library/<组>/<子目录> 下的 SKILL.md 必须一起装进去',
  )
})

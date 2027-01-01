import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { uninstall } from '../lib/uninstall.js'
import { runPurge } from '../lib/commands.js'
import { readState } from '../lib/state.js'
import { currentDir, versionsRoot } from '../lib/versions.js'
import { injectPath } from '../lib/home.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
// 别让 listPatchBackups/patchRevert 扫到仓库里的真 backup-*
process.env.DSH_PURGE_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-un-repo-'))

function tempDir(prefix = 'purge-un-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 造一个「装好了」的 home：两个 profile 登记、原生面板版本容器、注入开启、用户数据。 */
function installedHome() {
  const home = tempDir()
  const repo = tempDir('purge-un-src-')
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'dsh-go-purge-full', version: '1.6.3' }))

  for (const name of ['web', 'other']) {
    const dir = path.join(home, 'profiles', name)
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: `profile-${name}`,
        dependencies: { 'dsh-go-purge-full': `link:${repo}`, 'some-other-plugin': '^1.0.0' },
        dsh: { profile: { bundles: ['some-other-plugin', 'dsh-go-purge-full'] } },
      }),
    )
    fs.symlinkSync(repo, path.join(dir, 'node_modules', 'dsh-go-purge-full'), 'dir')
  }

  const plugins = path.join(home, 'dsh-go', 'plugins')
  fs.mkdirSync(path.join(plugins, 'dsh-go-purge-full-versions', '1.6.3', 'lib'), { recursive: true })
  fs.mkdirSync(path.join(plugins, 'dsh-go-purge-full-versions', '1.6.2'), { recursive: true })
  fs.writeFileSync(path.join(plugins, 'dsh-go-purge-full-versions', '1.6.3', 'package.json'), JSON.stringify({ name: 'dsh-go-purge-full', version: '1.6.3' }))
  fs.symlinkSync(path.join('dsh-go-purge-full-versions', '1.6.3'), path.join(plugins, 'dsh-go-purge-full'), 'dir')
  fs.writeFileSync(path.join(home, 'dsh-go', 'ui.json'), JSON.stringify({ version: 1, hide: ['pluginCapsule', 'userKeptItem'] }, null, 2))

  fs.mkdirSync(path.join(home, 'dsh-purge', 'config-guard'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-purge', 'state.json'), JSON.stringify({ enabled: true }))
  fs.writeFileSync(path.join(home, 'dsh-purge', 'models.json'), JSON.stringify(['deepseek-chat']))
  fs.writeFileSync(path.join(home, 'dsh-purge', 'config-guard', 'guard.json'), JSON.stringify({ last: 'x' }))
  fs.writeFileSync(injectPath(home), '# purge prompt body\n')

  return { home, repo, engineRoot: tempDir('purge-un-engine-') }
}

test('一键卸载：清掉补丁外的所有安装痕迹，用户数据原样保留', () => {
  const { home, engineRoot } = installedHome()
  const r = uninstall(home, { root: engineRoot })
  assert.equal(r.ok, true)

  // profile 登记：两个 profile 都摘干净，其它依赖/插件不动
  for (const name of ['web', 'other']) {
    const dir = path.join(home, 'profiles', name)
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    assert.equal(j.dependencies['dsh-go-purge-full'], undefined)
    assert.equal(j.dependencies['some-other-plugin'], '^1.0.0')
    assert.deepEqual(j.dsh.profile.bundles, ['some-other-plugin'])
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'dsh-go-purge-full')), false)
  }

  // 原生面板目录与版本容器
  assert.equal(fs.existsSync(currentDir(home)), false)
  assert.equal(fs.existsSync(versionsRoot(home)), false)

  // 注入：关掉、主文件删掉、正文有备份
  assert.equal(readState(home).enabled, false)
  assert.equal(fs.existsSync(injectPath(home)), false)
  const backups = fs.readdirSync(path.join(home, 'dsh-purge', 'backups'))
  assert.ok(backups.some((n) => n.startsWith('prompt-inject.md')), backups.join(','))
  assert.ok(r.text.includes('正文备份：'), r.text)

  // ui.json：撤掉我们加的隐藏项，用户自己加的保留
  const ui = JSON.parse(fs.readFileSync(path.join(home, 'dsh-go', 'ui.json'), 'utf8'))
  assert.deepEqual(ui.hide, ['userKeptItem'])

  // 用户数据保留
  assert.equal(fs.existsSync(path.join(home, 'dsh-purge', 'models.json')), true)
  assert.equal(fs.existsSync(path.join(home, 'dsh-purge', 'config-guard', 'guard.json')), true)
  assert.ok(r.text.includes(path.join(home, 'dsh-purge')), '要说明保留路径')
  assert.ok(r.text.includes('models.json'), r.text)
})

test('幂等：重复卸载不报错，第二次全是「已经没有」', () => {
  const { home, engineRoot } = installedHome()
  uninstall(home, { root: engineRoot })
  const again = uninstall(home, { root: engineRoot })
  assert.equal(again.ok, true)
  assert.ok(again.text.includes('没有发现 profile 登记'), again.text)
  assert.ok(again.text.includes('原生面板目录不在'), again.text)
  assert.ok(again.text.includes('没有正文主文件'), again.text)
  assert.equal(fs.existsSync(path.join(home, 'dsh-purge', 'models.json')), true, '用户数据不能被第二次跑删掉')
})

test('指定 profile：只清那一个，另一个原样', () => {
  const { home, repo, engineRoot } = installedHome()
  uninstall(home, { profile: 'web', root: engineRoot })
  const web = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'web', 'package.json'), 'utf8'))
  const other = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'other', 'package.json'), 'utf8'))
  assert.equal(web.dependencies['dsh-go-purge-full'], undefined)
  assert.equal(other.dependencies['dsh-go-purge-full'], 'link:' + repo)
  assert.ok(other.dsh.profile.bundles.includes('dsh-go-purge-full'))
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'other', 'node_modules', 'dsh-go-purge-full')), true)
})

test('/purge uninstall 命令走同一份卸载逻辑', () => {
  const { home, engineRoot } = installedHome()
  const out = runPurge('uninstall', { home, config: { aiRoot: engineRoot } })
  assert.ok(out.includes('第 1 步 / 5'), out)
  assert.ok(out.includes('第 5 步 / 5'), out)
  assert.equal(fs.existsSync(currentDir(home)), false)
  assert.equal(readState(home).enabled, false)
  assert.equal(fs.existsSync(path.join(home, 'dsh-purge', 'models.json')), true)
})

test('install.sh --uninstall 端到端：打印每一步并清掉登记与目录', () => {
  const { home, engineRoot } = installedHome()
  const out = execFileSync('sh', [path.join(ROOT, 'install.sh'), '--uninstall'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, DSH_AI_ROOT: engineRoot, DSH_PURGE_REPO_ROOT: process.env.DSH_PURGE_REPO_ROOT },
  })
  assert.ok(out.includes('dsh-go-purge-full 卸载'), out)
  assert.ok(out.includes('第 1 步 / 5'), out)
  assert.ok(out.includes('第 3 步 / 5'), out)
  assert.ok(out.includes('第 5 步 / 5'), out)
  assert.equal(fs.existsSync(currentDir(home)), false)
  assert.equal(fs.existsSync(path.join(home, 'profiles', 'web', 'node_modules', 'dsh-go-purge-full')), false)
  const j = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'web', 'package.json'), 'utf8'))
  assert.equal(j.dependencies['dsh-go-purge-full'], undefined)
  assert.equal(fs.existsSync(path.join(home, 'dsh-purge', 'models.json')), true)
  // 再跑一次不报错
  const again = execFileSync('sh', [path.join(ROOT, 'install.sh'), '--uninstall'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, DSH_AI_ROOT: engineRoot, DSH_PURGE_REPO_ROOT: process.env.DSH_PURGE_REPO_ROOT },
  })
  assert.ok(again.includes('卸载完成'), again)
})

test('install.sh --help 列出 --uninstall；--dry 与 --uninstall 互斥', () => {
  const help = execFileSync('sh', [path.join(ROOT, 'install.sh'), '--help'], { encoding: 'utf8' })
  assert.ok(help.includes('--uninstall'), help)
  assert.throws(() => {
    execFileSync('sh', [path.join(ROOT, 'install.sh'), '--uninstall', '--dry'], { encoding: 'utf8', stdio: 'pipe' })
  }, /--dry 不支持 --uninstall/)
})

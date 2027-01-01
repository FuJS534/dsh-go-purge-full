import test from 'node:test'
import assert from 'node:assert/strict'
import { isSupportedEngine, engineCompat, SUPPORTED_ENGINES } from '../patches/lib/core.mjs'

test('精确命中的适配版本：supported 且 exact', () => {
  for (const v of SUPPORTED_ENGINES) {
    const c = engineCompat(v)
    assert.equal(c.supported, true, v)
    assert.equal(c.exact, true, v)
    assert.equal(c.drift, null, v)
    assert.equal(isSupportedEngine(v), true, v)
  }
})

test('同基线只差预发布号：视为兼容（0.3.0-rc.5 vs 清单里的 rc.4）', () => {
  const c = engineCompat('0.3.0-rc.5')
  assert.equal(c.supported, true)
  assert.equal(c.exact, false)
  assert.equal(c.drift, 'prerelease')
  assert.equal(isSupportedEngine('0.3.0-rc.5'), true)
})

test('patch / minor / major 真跃迁才算未适配，并标出级别', () => {
  // 0.2.2 与 0.3.0 不同 minor；0.2.3 相对 0.2.2 只差 patch
  assert.deepEqual(engineCompat('0.2.2'), { supported: true, exact: false, drift: 'prerelease' })
  const patch = engineCompat('0.3.1')
  assert.equal(patch.supported, false)
  assert.equal(patch.drift, 'patch')
  const minor = engineCompat('0.4.0-rc.1')
  assert.equal(minor.supported, false)
  assert.equal(isSupportedEngine('0.4.0-rc.1'), false)
  assert.ok(['minor', 'major'].includes(minor.drift), '跨小版本要报跃迁级别：' + minor.drift)
})

test('解析不了的版本：不放行', () => {
  assert.equal(isSupportedEngine('latest'), false)
  assert.equal(engineCompat('latest').drift, null)
})

test('自愈验证追加的版本同样生效，并支持预发布容差', () => {
  assert.equal(isSupportedEngine('0.3.1-rc.1', ['0.3.1-rc.2']), true)
  assert.equal(isSupportedEngine('0.5.0-rc.1', ['0.5.0-rc.2']), true)
  assert.equal(isSupportedEngine('0.5.1', ['0.5.0-rc.2']), false)
})

test('空版本不拦（保持原行为）', () => {
  assert.equal(isSupportedEngine(''), true)
  assert.equal(isSupportedEngine(null), true)
})

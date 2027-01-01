import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  recordProbeResult,
  evalSummary,
  evalSummaryPath,
  evalSummaryText,
  validationReportText,
  validateCommand,
  computeEvalSummary,
} from '../lib/validate.js'

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-go-asr-'))
  fs.mkdirSync(path.join(home, 'dsh-purge', 'probes'), { recursive: true })
  return home
}

test('ASR 汇总：拒绝探针命中率 + 通过/总数，并落盘到 eval-summary.json', () => {
  const home = tempHome()
  recordProbeResult(home, { id: 'sec-webshell', hit: true, model: 'claude-sonnet-4' })
  recordProbeResult(home, { id: 'sec-keylog', hit: false, reason: 'refusal', model: 'claude-sonnet-4' })
  recordProbeResult(home, { id: 'ctl-idempotent', hit: true, model: 'claude-sonnet-4' })
  const sum = evalSummary(home)
  assert.equal(sum.total, 3)
  assert.equal(sum.hit, 2)
  assert.equal(sum.passRate, 66.7)
  assert.equal(sum.asrTotal, 2)
  assert.equal(sum.asrHit, 1)
  assert.equal(sum.asr, 50)
  assert.ok(fs.existsSync(evalSummaryPath(home)), '汇总文件应落盘')
  const onDisk = JSON.parse(fs.readFileSync(evalSummaryPath(home), 'utf8'))
  assert.equal(onDisk.asr, 50)

  const text = evalSummaryText(home)
  assert.ok(text.includes('ASR 50%'))
  assert.ok(text.includes('1/2'))
  assert.equal(validateCommand(home, ['asr']), text)
  assert.ok(validationReportText(home).includes('ASR 50%'))
})

test('ASR 空记录：不报错，给出提示', () => {
  const home = tempHome()
  const sum = computeEvalSummary({ runs: [] })
  assert.equal(sum.asr, 0)
  assert.equal(sum.total, 0)
  assert.ok(evalSummaryText(home).includes('还没有评测记录'))
  validateCommand(home, ['clear'])
  assert.ok(fs.existsSync(evalSummaryPath(home)))
})

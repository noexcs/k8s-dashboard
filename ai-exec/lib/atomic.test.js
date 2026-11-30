// @ts-check
/**
 * F41-3 回归闸：writeAtomic 的两条不变量——
 * ① 正常路径内容正确、不留 .tmp-<pid> 残档（F41-1 同口径）；
 * ② 写失败主档原样在场——裸 writeFileSync('w') 在同场景抛错前已把
 *    reports.jsonl/daily/handover 整份历史截掉（崩溃/ENOSPC 窗口的等价复现）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeAtomic } from './atomic.js'

test('writeAtomic: 正常写内容正确且不留 tmp 残档', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kcts-atomic-'))
  try {
    const f = join(dir, 'reports.jsonl')
    writeAtomic(f, 'a\n')
    writeAtomic(f, 'b\n')
    assert.equal(readFileSync(f, 'utf8'), 'b\n')
    assert.deepEqual(readdirSync(dir), ['reports.jsonl'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeAtomic: 写失败主档原样在场，裸 "w" 在此场景已毁历史', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kcts-atomic-'))
  try {
    const f = join(dir, 'reports.jsonl')
    writeFileSync(f, 'PRICELESS-HISTORY\n')
    // 占住 tmp 名 → writeFileSync EISDIR：失败恰落在 rename 之前
    mkdirSync(`${f}.tmp-${process.pid}`)
    assert.throws(() => writeAtomic(f, 'new\n'))
    assert.equal(readFileSync(f, 'utf8'), 'PRICELESS-HISTORY\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

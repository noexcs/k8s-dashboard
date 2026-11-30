// @ts-check
/**
 * 同族事实漂移闸（derive-and-gate）：段名/维度名在四处各有一份手抄——
 * attemptAll('label')、DIM_SECTIONS 键与值、findings 的 { id }、server 侧叫人判据
 * CRIT_SECTIONS。F20-P1 实证过失配后果（键用变量名,6/10 维降级被静默吞,
 * webhook 假叫修/假恢复实测复现）。本闸让「改一处忘另一处」直接红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { CRIT_SECTIONS, DIM_SECTIONS } = await import('./inspect.js')
const SRC = readFileSync(new URL('./inspect.js', import.meta.url), 'utf8')

const labels = new Set([...SRC.matchAll(/attemptAll\('([^']+)'/g)].map((m) => m[1] ?? ""))
const sectionIds = new Set([...SRC.matchAll(/\{\s*id:\s*'([a-z-]+)'/g)].map((m) => m[1] ?? ""))

test('DIM_SECTIONS 键 == attemptAll label 实值（F20-P1 防回归）', () => {
  assert.ok(labels.size >= 10, `label 抽取本身失效(size=${labels.size}),闸不许静默空转`)
  assert.deepEqual(Object.keys(DIM_SECTIONS).sort(), [...labels].sort())
})

test('DIM_SECTIONS 值与 CRIT_SECTIONS 都是真实产出的段 id', () => {
  assert.ok(sectionIds.size >= 9, `段 id 抽取本身失效(size=${sectionIds.size})`)
  for (const secs of Object.values(DIM_SECTIONS)) {
    for (const s of secs) assert.ok(sectionIds.has(s), `DIM_SECTIONS 挂了不存在的段:${s}`)
  }
  for (const s of CRIT_SECTIONS) assert.ok(sectionIds.has(s), `CRIT_SECTIONS 挂了不存在的段:${s}`)
})

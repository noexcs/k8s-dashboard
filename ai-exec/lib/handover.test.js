// @ts-check
/**
 * 交接账 ackUnknown 三态回归（F42Web 复核 R1）：
 * listAll/listRecent 的 ackUnknown 判据是 `ackedTs === undefined`——该缺键唯一合法
 * 来源是「接班回写上线前的旧档」。save() 曾不落该键,新档与旧档同形:弹层「待接班」
 * 永久不可达、tooltip 谎报病因、与深链页「确认接班」口径相反。
 * 区分器=save 落 ackedTs:null;markAcked 覆盖为真时间戳。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.PI_DATA_DIR = mkdtempSync(join(tmpdir(), 'kcts-handover-'))
const { save, listRecent, markAcked } = await import('./handover.js')
const FILE = join(process.env.PI_DATA_DIR, 'handover.jsonl')

test('F42Web-R1:新档落 ackedTs:null,不误标 ackUnknown', () => {
  writeFileSync(FILE, '')
  const { id } = save({ cluster: 'c1', md: '# 班报表' })
  const raw = JSON.parse(readFileSync(FILE, 'utf8').trim())
  assert.equal(raw.ackedTs, null, '新档必须落 ackedTs:null 区分器')
  const h = listRecent('c1').find((x) => x.id === id)
  assert.equal(h?.ackUnknown, undefined, '新档(未被接班)不得 ackUnknown,应走「待接班」分支')
})

test('F42Web-R1:旧档(缺 ackedTs 键)仍 ackUnknown', () => {
  appendFileSync(FILE, JSON.stringify({ id: 'old1', ts: '2026-01-01T00:00:00Z', cluster: 'c1', md: 'm' }) + '\n')
  const h = listRecent('c1').find((x) => x.id === 'old1')
  assert.equal(h?.ackUnknown, true, '回写上线前旧档必须 ackUnknown')
})

test('F42Web-R1:markAcked 覆盖 null→真时间戳,ackUnknown 消失', () => {
  writeFileSync(FILE, '')
  const { id } = save({ cluster: 'c2', md: 'm' })
  assert.equal(markAcked(id, 'alice'), true)
  const h = listRecent('c2').find((x) => x.id === id)
  assert.ok(typeof h?.ackedTs === 'string' && h.ackedTs.length > 0, '接班后 ackedTs 为真时间戳')
  assert.equal(h?.ackUnknown, undefined)
})

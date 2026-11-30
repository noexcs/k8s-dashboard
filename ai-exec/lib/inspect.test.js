// @ts-check
/**
 * degraded 链回归（F20-P1/P2）：
 * ① DIM_SECTIONS 键必须等于 attemptAll 的 label 实值——曾用变量名 deps/sts/… 作键,
 *    `?? []` 静默吞掉 6/10 维度的降级,unready-workloads 三个来源维零保护、
 *    假恢复实测复现。本测试逐维 429 → 断言对应段的 degradedSections 非空。
 * ② 恢复轮不许把「上一份降级」的存量报成新增（inPrevDeg）,降级轮不许报恢复（inNowDeg）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.PI_DATA_DIR = mkdtempSync(join(tmpdir(), 'kcts-inspect-'))
const { inspectCluster, findingKey } = await import('./inspect.js')

/** @param {string} kind @param {string} ns @param {string} name @param {object} [extra] */
const obj = (kind, ns, name, extra = {}) => ({ apiVersion: 'v1', kind, metadata: { name, namespace: ns, uid: `${kind}-${ns}-${name}` }, ...extra })
/** @param {any[]} items */
const listRes = (items) => ({ kind: 'List', apiVersion: 'v1', metadata: {}, items })

/** 健康集群的十维数据；deployments 里一个 NotReady 目标（unready-workloads 键） */
function healthy() {
  return {
    '/apis/apps/v1/deployments': listRes([obj('Deployment', 'ns', 'web', { spec: { replicas: 2 }, status: { readyReplicas: 1 } })]),
    '/apis/apps/v1/statefulsets': listRes([]),
    '/apis/apps/v1/daemonsets': listRes([]),
    '/apis/batch/v1/jobs': listRes([]),
    '/apis/batch/v1/cronjobs': listRes([]),
    '/api/v1/pods': listRes([]),
    '/api/v1/nodes': listRes([]),
    '/api/v1/events': listRes([]),
    '/api/v1/resourcequotas': listRes([]),
    '/api/v1/secrets': listRes([]),
  }
}

/** 用 fetch stub 模拟某维度 429,其余维度返回给定数据 */
/** @param {Record<string, any>} table @param {string[]} failPaths */
function stubFetch(table, failPaths) {
  globalThis.fetch = async (u) => {
    const path = new URL(String(u)).pathname.replace(/^\/clusters\/[^/]+/, '')
    if (failPaths.some((p) => path.startsWith(p))) {
      return new Response(JSON.stringify({ kind: 'Status', code: 429, message: 'Too Many Requests' }), { status: 429, headers: { 'content-type': 'application/json' } })
    }
    const body = table[path] ?? listRes([])
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

const dimCases = /** @type {const} */ ([
  ['/apis/apps/v1/deployments', 'unready-workloads'],
  ['/apis/apps/v1/statefulsets', 'unready-workloads'],
  ['/apis/apps/v1/daemonsets', 'unready-workloads'],
  ['/apis/batch/v1/cronjobs', 'suspended-crons'],
  ['/api/v1/resourcequotas', 'quota-pressure'],
  ['/api/v1/secrets', 'tls-certs-expiring'],
])

test('F20-P1:每维失败都把受影响段写进 degradedSections（label↔DIM_SECTIONS 键对齐）', async () => {
  for (const [failPath, section] of dimCases) {
    stubFetch(healthy(), [failPath])
    const { report } = await inspectCluster('d20', undefined)
    assert.ok((report.degradedSections ?? []).includes(section), `${failPath} 429 应点名 ${section}，实得 ${JSON.stringify(report.degradedSections)}`)
  }
})

test('F20-P2:降级轮不假恢复、恢复轮不假新增（单维 429→恢复，存量读数不变）', async () => {
  const cluster = 'd20b'
  const key = findingKey({ id: 'unready-workloads' }, { ns: 'ns', kind: 'Deployment', name: 'web' })
  // R1 基线：健康读数（含 1 条 unready）→ 首巡 added 含该键
  stubFetch(healthy(), [])
  const r1 = await inspectCluster(cluster, undefined)
  assert.ok(r1.diff.added.includes(key), `R1 首巡应 added ${key}`)
  // R2 降级：deployments 429 → 该段禁止假「恢复」
  stubFetch(healthy(), ['/apis/apps/v1/deployments'])
  const r2 = await inspectCluster(cluster, undefined)
  assert.ok((r2.report.degradedSections ?? []).includes('unready-workloads'))
  assert.ok(!r2.diff.resolved.includes(key), `R2 降级轮 resolved 不得含 ${key}（读不到≠恢复）`)
  assert.ok(!r2.diff.added.includes(key), `R2 降级轮 added 不得含 ${key}`)
  // R3 恢复：读数与 R1 完全一致 → 存量从未消失，禁止报「新增」（否则 webhook 二次假叫修）
  stubFetch(healthy(), [])
  const r3 = await inspectCluster(cluster, undefined)
  assert.ok(!r3.diff.added.includes(key), `R3 恢复轮 added 不得含 ${key}（上一份该段降级，基线残缺）`)
  assert.ok(!r3.diff.resolved.includes(key), `R3 该异常仍在，不得报恢复`)
})

test('F21-P2:降级窗内真新增延迟一轮补叫（深基线），存量仍不假新增', async () => {
  const cluster = 'd21'
  const depKey = findingKey({ id: 'unready-workloads' }, { ns: 'ns', kind: 'Deployment', name: 'web' })
  const stsKey = findingKey({ id: 'unready-workloads' }, { ns: 'ns', kind: 'StatefulSet', name: 'db' })
  const stsOnly = (/** @type {any[]} */ extraSts) => ({
    ...healthy(),
    '/apis/apps/v1/statefulsets': listRes(extraSts),
  })
  // R1 基线全健康
  stubFetch(healthy(), [])
  await inspectCluster(cluster, undefined)
  // R2 降级窗：deployments 429 且窗内新增 sts db——段级排除,本轮保守不叫
  stubFetch(stsOnly([obj('StatefulSet', 'ns', 'db', { spec: { replicas: 1 }, status: { readyReplicas: 0 } })]), ['/apis/apps/v1/deployments'])
  const r2 = await inspectCluster(cluster, undefined)
  assert.ok((r2.report.degradedSections ?? []).includes('unready-workloads'))
  assert.ok(!r2.diff.added.includes(stsKey), 'R2 窗内真新增当轮抑制（保守一轮）')
  // R3 恢复：sts db 是真新增——深基线（R1 无 db）判新增，延迟一轮补叫
  stubFetch(stsOnly([obj('StatefulSet', 'ns', 'db', { spec: { replicas: 1 }, status: { readyReplicas: 0 } })]), [])
  const r3 = await inspectCluster(cluster, undefined)
  assert.ok(r3.diff.added.includes(stsKey), 'R3 恢复轮必须补叫窗内真新增（不得永久静默）')
  assert.ok(!r3.diff.added.includes(depKey), 'R3 存量 web 不在恢复轮假新增（深基线已有）')
})

// F42-P2:failed-jobs 判据=「一次都没成功」∪「Failed=True condition」,running 段用
// 同一并集排除——旧判据让 Failed=True 的永久失败 Job 从两段同时蒸发(CRIT 不叫修)
test('F42-P2:Failed=True 的 Job 进 failed-jobs 且不双计入 running', async () => {
  /** @param {any[]} jobs */
  const withJobs = (jobs) => ({ ...healthy(), '/apis/batch/v1/jobs': listRes(jobs) })
  const cluster = 'd20j'
  // J1: 并行 Job, succeeded=1 且 Failed=True(永久失败分片)——旧判据两段全无
  // J2: Failed=True 且 failed=0(手动删/条件先行)——旧判据两段全无
  // J3: 正常在跑(active=1, 无失败条件)——应进 running-jobs
  stubFetch(withJobs([
    obj('Job', 'ns', 'j1', { spec: { completions: 2 }, status: { succeeded: 1, failed: 1, active: 0, conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }] } }),
    obj('Job', 'ns', 'j2', { spec: {}, status: { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded' }] } }),
    obj('Job', 'ns', 'j3', { spec: { completions: 2 }, status: { succeeded: 0, active: 1 } }),
  ]), [])
  const { report } = await inspectCluster(cluster, undefined)
  /** @param {string} id */
  const names = (id) => (report.findings?.find((/** @type {any} */ f) => f.id === id)?.entries ?? []).map((/** @type {any} */ i) => i.name)
  const failed = names('failed-jobs')
  const running = names('running-jobs')
  assert.ok(failed.includes('j1'), `Failed=True&&succeeded=1 应进 failed-jobs，实得 ${JSON.stringify(failed)}`)
  assert.ok(failed.includes('j2'), `Failed=True&&failed=0 应进 failed-jobs，实得 ${JSON.stringify(failed)}`)
  assert.ok(!running.includes('j1') && !running.includes('j2'), `Failed=True 的 Job 不得双计入 running，实得 ${JSON.stringify(running)}`)
  assert.ok(running.includes('j3'), `正常在跑的 Job 仍应进 running-jobs，实得 ${JSON.stringify(running)}`)
})

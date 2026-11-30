// @ts-check
/**
 * F36-P3 回归：wait_rollout 采样 sleep 必须夹逼剩余额度。
 * 未修现场：cap 下限 10s 档下 3s/8s 固定 sleep 档不看剩余额度，末拍睡越预算
 * （实测 12022ms 才收口，8s 档最坏 +8s）。行为判据=运行级：import 前整体替换
 * 全局 fetch（k8s.js doFetch 走全局 fetch，零 socket、无并发尾流），timeoutSec
 * 夹到下限 10s 全程 ~10s——删夹逼必红（12022 > 10500）。静态闸只留 drain 同型
 * 档在场一条（内联字面式正则对等价重构会假红，不当行为判据，F36Exec 复核口径）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.PI_DATA_DIR = mkdtempSync(join(tmpdir(), 'kcts-waitbudget-'))
process.env.K8S_BACKEND_BASE = 'http://stub:1'

const dep = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'default', generation: 2 },
  spec: { replicas: 1 },
  status: { readyReplicas: 0, updatedReplicas: 0, replicas: 0, availableReplicas: 0, observedGeneration: 2 },
}
let hits = 0
globalThis.fetch = async () => {
  hits++
  return new Response(JSON.stringify(dep), { status: 200 })
}
const { buildDeployTools } = await import('./tools-deploy.js')

test('F36-P3:timeoutSec 上限内含调度抖动不越界（运行级，~10s）', async () => {
  const t0 = Date.now()
  const r = await buildDeployTools({ value: 'c1' }).wait_rollout
    .execute('x', { ns: 'default', name: 'web', timeoutSec: 10 }, undefined)
  const elapsed = Date.now() - t0
  const d = /** @type {any} */ (r.details ?? r)
  assert.ok(elapsed <= 10_500, `elapsed=${elapsed}ms 越出 cap 10s+500ms 容差——夹逼丢失`)
  assert.equal(d.converged, false)
  assert.ok(hits >= 3, `轮询次数异常(${hits})，测试本身失效`)
})

test('F36-P3:drain 同型夹逼在场（两处同意图不许单侧漂移）', () => {
  const nodes = readFileSync(new URL('./nodes.js', import.meta.url), 'utf8')
  assert.ok(/Math\.min\(500, Math\.max\(50, deadline - Date\.now\(\)\)\)/.test(nodes),
    'drain 轮询 sleep 夹逼被删——与 wait_rollout 同型修法必须同批在场')
})

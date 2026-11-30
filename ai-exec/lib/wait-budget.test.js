// @ts-check
/**
 *  回归：wait_rollout 采样 sleep 必须夹逼剩余额度。
 * 未修现场：cap 下限 10s 档下 3s/8s 固定 sleep 档不看剩余额度，末拍睡越预算
 * （实测 12022ms 才收口，8s 档最坏 +8s）。行为判据=运行级：import 前整体替换
 * 全局 fetch（k8s.js doFetch 走全局 fetch，零 socket、无并发尾流），timeoutSec
 * 夹到下限 10s 全程 ~10s——删夹逼必红（12022 > 10500）。静态闸只留 drain 同型
 * 档在场一条（内联字面式正则对等价重构会假红，不当行为判据， 复核口径）。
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

test('timeoutSec 上限内含调度抖动不越界（运行级，~10s）', async () => {
  const t0 = Date.now()
  const r = await buildDeployTools({ value: 'c1' }).wait_rollout
    .execute('x', { ns: 'default', name: 'web', timeoutSec: 10 }, undefined)
  const elapsed = Date.now() - t0
  const d = /** @type {any} */ (r.details ?? r)
  assert.ok(elapsed <= 10_500, `elapsed=${elapsed}ms 越出 cap 10s+500ms 容差——夹逼丢失`)
  assert.equal(d.converged, false)
  assert.ok(hits >= 3, `轮询次数异常(${hits})，测试本身失效`)
})

test('drain 同型夹逼在场（两处同意图不许单侧漂移）', () => {
  const nodes = readFileSync(new URL('./nodes.js', import.meta.url), 'utf8')
  assert.ok(/Math\.min\(500, Math\.max\(50, deadline - Date\.now\(\)\)\)/.test(nodes),
    'drain 轮询 sleep 夹逼被删——与 wait_rollout 同型修法必须同批在场')
})

//  回归闸（运行级）：末拍黑洞按 exhausted 收口。未修现场：tick 级
// AbortSignal.timeout 到点抛错直落 safe() 折成裸 error—— 的
// converged:false+末次快照恰在黑洞场景不可达，模型反复空转重调。
// 桩:首拍 200（拿到快照），此后 fetch 永挂只随 signal 拒绝。
test('末拍探测黑洞 → exhausted+末次快照收口，不折裸 error（~7s）', async () => {
  let n = 0
  globalThis.fetch = async (_u, opts) => {
    n++
    if (n === 1) return new Response(JSON.stringify(dep), { status: 200 })
    const sig = opts?.signal
    return new Promise((_, rej) => {
      // AbortSignal.timeout 的计时器不锚住事件循环——纯 signal 桩在 node 22
      // 「loop 排空仍有 pending」直接掐死测试（生产有真 socket 不受此影响）。
      // ref'd 看门狗远大于 tick 预算：真实到点的永远是 tickSig 而非它。
      const watchdog = setTimeout(() => rej(new Error('stub watchdog（不应先到点）')), 30_000)
      sig?.addEventListener('abort', () => {
        clearTimeout(watchdog)
        rej(sig.reason)
      })
    })
  }
  const t0 = Date.now()
  const r = await buildDeployTools({ value: 'c1' }).wait_rollout
    .execute('x', { ns: 'default', name: 'web', timeoutSec: 10 }, undefined)
  const d = /** @type {any} */ (r.details ?? r)
  assert.equal(d.converged, false, `黑洞末拍必须按未收敛收口而非 error 形:${JSON.stringify(r).slice(0, 140)}`)
  assert.match(String(d.hint), /末次探测超时/)
  assert.ok(Date.now() - t0 < 11_000, '预算纪律不得被 catch 分支击穿')
})

// G-1 回归闸（运行级）：末拍 catch 只吞 tick 预算超时。未修现场：403 也被折成
// 「末次探测超时(黑洞/网络故障)」+waitedSec 谎报 cap——真实病因被换掉，比修法前
// 的诚实 {error} 更糟。桩:首拍 200、第二拍 403 forbidden。
test('G-1: 末拍 403 → 病因如实走 error，不伪装成探测超时', async () => {
  let n = 0
  globalThis.fetch = async () => {
    n++
    if (n === 1) return new Response(JSON.stringify(dep), { status: 200 })
    return new Response(JSON.stringify({ kind: 'Status', code: 403, message: 'forbidden by policy' }), { status: 403 })
  }
  const t0 = Date.now()
  const r = /** @type {any} */ (
    await buildDeployTools({ value: 'c1' }).wait_rollout.execute('x', { ns: 'default', name: 'web', timeoutSec: 10 }, undefined)
  )
  const s = JSON.stringify(r.details ?? r)
  assert.doesNotMatch(s, /末次探测超时/, `403 被伪装成黑洞超时:${s.slice(0, 160)}`)
  assert.match(s, /403|forbidden/, `真实病因必须可见:${s.slice(0, 160)}`)
  assert.ok(Date.now() - t0 < 6_000, '403 当场出结论，不进下一拍')
})

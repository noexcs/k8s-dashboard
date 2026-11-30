// @ts-check
/**
 * F40-P3 回归闸（运行级，wait-budget.test.js 同手法）：helmActionStatus 的承诺
 * 「≤6 轮 × 1.5s」必须有真实时限。未修现场：request() 不自持超时，上游挂起时
 * 单拍挂到 undici headersTimeout（实测级=分钟），写已落地而结果长时间不可见。
 * 桩 fetch 永不 resolve（仅随 signal 拒绝）→ 必须在 12s 预算内落 unknown；
 * 删 AbortSignal.timeout(remain) 夹逼本闸直接挂死转红（test timeout 25s）。
 * 成功拍先行：证明预算不吞正常快路径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.PI_DATA_DIR = mkdtempSync(join(tmpdir(), 'kcts-helmbudget-'))
process.env.K8S_BACKEND_BASE = 'http://stub:1'

/** @type {(url: string, opts?: { signal?: AbortSignal }) => Promise<Response>} */
let behavior = async () => {
  throw new Error('stub 未装')
}
globalThis.fetch = (/** @type {unknown} */ url, /** @type {any} */ opts) => behavior(String(url), opts)

const { helmActionStatus } = await import('./tools-helpers.js')

test('helm action 状态:快路径秒回终态,不受预算影响', async () => {
  behavior = async () =>
    new Response(JSON.stringify({ status: 'deployed', message: 'revision 3' }), { status: 200 })
  const r = await helmActionStatus('c', 'rel', 'install', 'ns', undefined)
  assert.equal(r.status, 'deployed')
})

test('helm action 状态:上游挂起必须在 12s 预算内收口 unknown,不无限等', { timeout: 25_000 }, async () => {
  behavior = async (_url, opts) => {
    await new Promise((_res, rej) => {
      const t = setTimeout(() => rej(new Error('stub 不该活到 60s')), 600_000)
      opts?.signal?.addEventListener('abort', () => {
        clearTimeout(t)
        rej(new Error('stub-abort'))
      }, { once: true })
    })
    throw new Error('unreachable')
  }
  const t0 = Date.now()
  const r = await helmActionStatus('c', 'rel', 'upgrade', 'ns', undefined)
  const dt = Date.now() - t0
  assert.equal(r.status, 'unknown')
  assert.match(String(r.message), /12s/)
  assert.ok(dt >= 11_000, `轮询应打到预算耗尽才收口,实测 ${dt}ms(早退=预算误伤轮次)`)
  assert.ok(dt < 14_500, `12s 预算必须收口,实测 ${dt}ms(删单拍超时夹逼即红至此)`)
})

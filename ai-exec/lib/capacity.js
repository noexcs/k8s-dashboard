// 集群承诺水位（容量视角最小闭环）：allocatable 总量 vs requests 承诺总量。
// 与 kubectl describe node 的 Allocated resources 同口径（requests 承诺，非实时用量）——
// metrics-server 可缺，承诺水位永远可算，回答「还能塞多少」用的就是这个。
import { list } from './k8s.js'
import { parseQty as qty } from './tools-helpers.js'
import { committedByNode } from './nodes.js'

/** @param {string | number | null | undefined} v @returns {number} */
function parseQty(v) {
  // F24-P3:第三份自写解析器(未知后缀→0、缺 n/u/k/P/E/Pi/Ei/指数)退役,
  // 与 tools-helpers 单一口径——三份互不一致时 capacity 与 node_view 同屏打架
  return v == null ? 0 : qty(String(v)) ?? 0
}

/**
 * 集群级承诺水位：Σallocatable vs Σrequests（按节点聚合后求和）。
 * @param {string} cluster @param {AbortSignal} [signal]
 * @returns {Promise<{ allocCpu: number, allocMem: number, reqCpu: number, reqMem: number, pctCpu: number | null, pctMem: number | null } | null>}
 */
export async function clusterCapacity(cluster, signal) {
  try {
    /** @type {string[]} */
    const notes = []
    const [{ items }, byNode] = await Promise.all([
      /** @type {Promise<{ items: { status?: { allocatable?: Record<string, string> } }[]}>} */ (list(cluster, '/api/v1/nodes', {}, signal)),
      committedByNode(cluster, signal, notes),
    ])
    let allocCpu = 0
    let allocMem = 0
    for (const n of items) {
      allocCpu += parseQty(n.status?.allocatable?.cpu)
      allocMem += parseQty(n.status?.allocatable?.memory)
    }
    let reqCpu = 0
    let reqMem = 0
    for (const v of Object.values(byNode)) {
      reqCpu += v.requestsCpu
      reqMem += v.requestsMem
    }
    return {
      allocCpu: Math.round(allocCpu * 10) / 10,
      // 0.1Gi 精度与 CPU 侧 0.1c 对称;整数 Gi 把 1.15Gi 演成 1Gi(-13%)。
      // 单位是 Gi 不是 bytes——前端曾按 bytes 格式化显示成「1B / 6B」
      allocMem: Math.round((allocMem / 1073741824) * 10) / 10,
      reqCpu: Math.round(reqCpu * 10) / 10,
      reqMem: Math.round((reqMem / 1073741824) * 10) / 10,
      // 分母 0（空集群）= 没有水位概念，null 显示 '-'，别冒充 0%
      pctCpu: allocCpu > 0 ? Math.round((reqCpu / allocCpu) * 100) : null,
      pctMem: allocMem > 0 ? Math.round((reqMem / allocMem) * 100) : null,
      // 口径告警随结果走（F5-P3）：截断集算出的水位必须让消费方与模型可见
      ...(notes.length ? { notes } : {}),
    }
  } catch {
    return null
  }
}

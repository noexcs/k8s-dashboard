// @ts-check
/**
 * 节点视角工具（契约 T1）：node_view 只读诊断 + drain 驱逐编排（写，走权限门）。
 * 纯导出模块：不 import tools.js；result/safe/parseQty 直接 import tools-helpers（逐字同实现）。
 * 导出 committedByNode 供 capacity.js/tools-overview.js 在 metrics-server 缺失时退化用（F13-P3 改正：原注谎报 tools.js）。
 */
import { Type } from 'typebox'
import { list, get, request, listAllPaged, BackendError, writeSignal, isWriteTimeout } from './k8s.js'
import { result, safe, parseQty, sleep } from './tools-helpers.js'

/** @param {number | null} v @returns {string} */
function fmtCpuQty(v) {
  if (v == null) return '-'
  return v < 1 ? `${Math.round(v * 1000)}m` : String(Math.round(v * 100) / 100)
}
/** 字节 → "123Mi" / "1.5Gi"（二进位） */
/** @param {number | null} v @returns {string} */
function fmtMemQty(v) {
  if (v == null) return '-'
  const units = ['B', 'Ki', 'Mi', 'Gi', 'Ti']
  let n = v
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${Math.round(n * 10) / 10}${units[i]}`
}

/** @param {number | null} part @param {number | null} whole @returns {number | null} */
function pct(part, whole) {
  return part != null && whole ? Math.round((part / whole) * 100) : null
}

// ---------- K8s 最小类型（只声明本模块用到的字段） ----------

/** @typedef {object} K8sCondition @property {string} type @property {string} status @property {string} [reason] @property {string} [message] @property {string} [lastHeartbeatTime] @property {string} [lastTransitionTime] */

/**
 * @typedef {object} K8sNode
 * @property {{ name: string; creationTimestamp?: string }} metadata
 * @property {{ unschedulable?: boolean; taints?: Array<{ key?: string; value?: string; effect?: string }> } & Record<string, unknown>} [spec]
 * @property {{
 *   conditions?: K8sCondition[];
 *   capacity?: Record<string, string>;
 *   allocatable?: Record<string, string>;
 *   nodeInfo?: Record<string, string>;
 *   addresses?: Array<{ type?: string; address?: string }>;
 * }} [status]
 */

/**
 * @typedef {object} K8sPod
 * @property {{ name: string; namespace?: string; ownerReferences?: Array<{ kind?: string; name?: string }> } & Record<string, unknown>} metadata
 * @property {{ nodeName?: string } & Record<string, unknown>} [spec]
 * @property {{ phase?: string } & Record<string, unknown>} [status]
 */

/**
 * 节点实时用量（v1 优先）。F30-P3:仅双 404（API 组未注册=真没装）返回 null；
 * 403/429/5xx/超时原样抛——调用方拿得到原因，「RBAC 未授权」不再被伪装成「metrics-server 不可用」。
 * @param {string} cluster @param {AbortSignal | undefined} [signal]
 */
async function listNodeMetrics(cluster, signal) {
  let firstErr
  try {
    return /** @type {{ items: Array<{ metadata: { name: string }; usage?: { cpu?: string; memory: string } }> }} */ (
      await list(cluster, '/apis/metrics.k8s.io/v1/nodes', {}, signal)
    ).items
  } catch (e) {
    firstErr = e
  }
  const s1 = firstErr && typeof firstErr === 'object' && 'status' in firstErr ? /** @type {{ status?: number }} */ (firstErr).status : undefined
  if (s1 !== 404) throw firstErr
  try {
    return /** @type {{ items: Array<{ metadata: { name: string }; usage?: { cpu?: string; memory: string } }> }} */ (
      await list(cluster, '/apis/metrics.k8s.io/v1beta1/nodes', {}, signal)
    ).items
  } catch (e2) {
    const s2 = e2 && typeof e2 === 'object' && 'status' in e2 ? /** @type {{ status?: number }} */ (e2).status : undefined
    if (s2 === 404) return null
    throw e2
  }
}

/**
 * Pod 实时用量（v1 优先、仅 404 回退 v1beta1；node_view 的 top5 pod 用，缺失由调用方兜住）。
 * @param {string} cluster @param {string | undefined} ns @param {AbortSignal | undefined} [signal]
 */
async function listPodMetrics(cluster, ns, signal) {
  const mid = ns ? `namespaces/${encodeURIComponent(ns)}/` : ''
  try {
    return /** @type {{ items: Array<{ metadata: { name: string; namespace?: string }; containers?: Array<{ usage?: { cpu?: string; memory?: string } }> }> }} */ (
      await list(cluster, `/apis/metrics.k8s.io/v1/${mid}pods`, {}, signal)
    ).items
  } catch (e) {
    // 仅 API 版本未注册（404）回退；鉴权/网络错误原样抛（safe 兜底）
    const status = e && typeof e === 'object' && 'status' in e ? /** @type {{ status?: number }} */ (e).status : undefined
    if (status !== 404) throw e
    return /** @type {{ items: Array<{ metadata: { name: string; namespace?: string }; containers?: Array<{ usage?: { cpu?: string; memory?: string } }> }> }} */ (
      await list(cluster, `/apis/metrics.k8s.io/v1beta1/${mid}pods`, {}, signal)
    ).items
  }
}

/**
 * 容器资源请求/上限（initContainers 按 k8s effective-request 语义取 max，不含 restart=never 的累加）。
 * @param {K8sPod} p @returns {{ requests: { cpu: number | null; memory: number | null }; limits: { cpu: number | null; memory: number | null } }}
 */
function podRequests(p) {
  const spec = /** @type {{ containers?: Array<{ resources?: Record<string, any> }>; initContainers?: Array<{ restartPolicy?: string; resources?: Record<string, any> }> }} */ (
    /** @type {unknown} */ (p.spec ?? {})
  )
  /** @param {'requests' | 'limits'} kind @returns {{ cpu: number | null; memory: number | null }} */
  const sum = (kind) => {
    let cpu = 0
    let mem = 0
    let anyCpu = false
    let anyMem = false
    const add = (/** @type {Record<string, any> | undefined} */ res) => {
      const c = parseQty(res?.[kind]?.cpu)
      const m = parseQty(res?.[kind]?.memory)
      if (c != null) {
        cpu += c
        anyCpu = true
      }
      if (m != null) {
        mem += m
        anyMem = true
      }
    }
    for (const c of spec.containers ?? []) add(c.resources)
    // init 容器语义（F4-P3/F4-P2 两半都补齐）：restartPolicy=Always 的 native sidecar
    // 常驻运行，requests 计入 Σcontainers 总和（spec.containers 永不含 init 容器，此前
    // 两条路径同时跳过 = sidecar 资源凭空消失）；普通 init 串行执行，取各维度最大值
    let ic = 0
    let im = 0
    for (const c of spec.initContainers ?? []) {
      const c1 = parseQty(c.resources?.[kind]?.cpu)
      const m1 = parseQty(c.resources?.[kind]?.memory)
      if (c.restartPolicy === 'Always') {
        if (c1 != null) {
          cpu += c1
          anyCpu = true
        }
        if (m1 != null) {
          mem += m1
          anyMem = true
        }
        continue
      }
      if (c1 != null) ic = Math.max(ic, c1)
      if (m1 != null) im = Math.max(im, m1)
    }
    // 没声明过该维度时保持 null（显示 '-'），别冒充 0 承诺
    // kubelet 有效请求 = max(Σcontainers, max(initContainers))，不是两者相加（F3-P3）：
    // init 串行执行完才起主容器；相加把「还能塞几个副本」系统性算少、容量卡跟着错
    return { cpu: anyCpu || ic > 0 ? Math.max(cpu ?? 0, ic) : null, memory: anyMem || im > 0 ? Math.max(mem ?? 0, im) : null }
  }
  return { requests: sum('requests'), limits: sum('limits') }
}

/**
 * 按节点聚合 Pod requests/limits 承诺水位（cpu 核、内存字节）。
 * 排除 Succeeded/Failed——已终结的 Pod 不占调度容量（与 kubectl describe node 的 Allocated resources 同口径）。
 * @param {string} cluster @param {AbortSignal | undefined} [signal]
 * @param {string[]} [notes] 可选告警收集器：分页触顶等口径告警 push 于此（F5-P3）
 * @returns {Promise<Record<string, {pods: number, requestsCpu: number, requestsMem: number, limitsCpu: number, limitsMem: number}>>}
 */
export async function committedByNode(cluster, signal, notes) {
  // 分页拉取（F4-P3）：无界全量 /api/v1/pods 在数千 Pod 集群是数百 MB 瞬时响应
  const { items, truncated } = await listAllPaged(cluster, '/api/v1/pods', {}, signal)
  // 触顶不许静默当全量（F5-P3，k8s.js listAllPaged 契约）：水位按截断集会系统性偏小
  if (truncated) notes?.push('Pod 清单触分页上限（80×500），承诺水位按截断集计算，实际更高')
  return committedFromPods(/** @type {K8sPod[]} */ (/** @type {unknown} */ (items)))
}

/** 内部聚合 helper：仅本模块 committedByNode 消费（F13-P3:曾 export 而零外部导入） */
/** @param {K8sPod[]} items */
function committedFromPods(items) {
  /** @type {Record<string, {pods: number, requestsCpu: number, requestsMem: number, limitsCpu: number, limitsMem: number}>} */
  // F31-P5:null 原型——节点名叫 constructor/__proto__ 时 {} 表让读取命中原型、
  // 写入直接污染全局 Object.*（NaN 水位 + 跨请求串数据），同 parseQty 的 hasOwn 纪律
  const out = Object.create(null)
  for (const p of items) {
    const node = p.spec?.nodeName
    if (!node) continue
    const phase = p.status?.phase
    if (phase === 'Succeeded' || phase === 'Failed') continue
    const r = out[node] ?? (out[node] = { pods: 0, requestsCpu: 0, requestsMem: 0, limitsCpu: 0, limitsMem: 0 })
    r.pods += 1
    const { requests, limits } = podRequests(p)
    r.requestsCpu += requests.cpu ?? 0
    r.requestsMem += requests.memory ?? 0
    r.limitsCpu += limits.cpu ?? 0
    r.limitsMem += limits.memory ?? 0
  }
  return out
}

// ---------- 工具 ----------

/**
 * @param {{ value: string }} clusterRef 当前会话集群名（可变引用，execute 时读取）
 * 返回类型 any：与 buildTools 字面量联合对齐（object 混入会让 def.execute 报错）
 * @returns {Record<string, any>}
 */
export function buildNodeTools(clusterRef) {
  const cluster = () => clusterRef.value

  return {
    node_view: {
      label: '节点视角',
      description:
        '节点诊断视角（只读）：回答「节点为何 NotReady / Pod 为何调度不上去 / 水位如何 / 还能不能再塞下 N 个 pod」优先用本工具，别用 k8s_get 捞原始 JSON 或 exec 进容器跑 df（宿主机情况只有这里能看到）。不带 name = 全节点摘要表（Ready/不可调度/taints/allocatable/承诺 requests 百分比/DS pod 数/pod 数）；带 name = 单节点深挖：conditions 全量（含 DiskPressure/PIDPressure）、kubelet/os 信息、capacity vs allocatable、requests+limits 承诺水位（永远有，不依赖 metrics-server，回答「还能塞多少」用这个口径）、taints、实时用量（metrics-server 缺失时 metrics=null 并附承诺水位 note）、该节点 Pod 列表、节点相关事件（含磁盘类 Warning：FreeDiskSpaceFailed/EvictionThresholdMet）。',
      parameters: Type.Object({
        name: Type.Optional(Type.String({ description: '节点名；缺省输出全节点摘要表' })),
      }),
      /** @param {string} _toolCallId @param {{ name?: string }} params @param {AbortSignal | undefined} signal */
      async execute(_toolCallId, params, signal) {
        const data = await safe(async () => {
          if (!params.name) {
            // 一份分页 Pod 列表喂两件事（F4-P3）：曾并发 committedByNode(全量) + podsRes(全量)
            // 拉两遍 /api/v1/pods；字段过滤与服务端同集合（排除 Succeeded/Failed），聚合复用
            const [nodesRes, podsRes] = await Promise.all([
              /** @type {Promise<{ items: K8sNode[] }>} */ (list(cluster(), '/api/v1/nodes', {}, signal)),
              listAllPaged(cluster(), '/api/v1/pods', { fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed' }, signal),
            ])
            const committed = committedFromPods(/** @type {any} */ (podsRes.items))
            // DS pod 数：ownerReferences kind=DaemonSet（从上面已拉的 pods 里筛，不再发一次全量 list）
            /** @type {Record<string, number>} */
            // F33-P3:null 原型——节点名=constructor 读命中 Object ctor、=__proto__ 写静默
            // 丢计数,与 F31-P5 committedFromPods 完全同构的毒表,同纪律补齐
            const dsByNode = Object.create(null)
            const pods = /** @type {K8sPod[]} */ (/** @type {unknown} */ (podsRes.items))
            for (const p of pods) {
              const node = p.spec?.nodeName
              if (!node) continue
              if ((p.metadata.ownerReferences ?? []).some((o) => o.kind === 'DaemonSet')) {
                dsByNode[node] = (dsByNode[node] ?? 0) + 1
              }
            }
            return {
              nodes: nodesRes.items.map((n) => {
                const ready = (n.status?.conditions ?? []).find((c) => c.type === 'Ready')
                const name = n.metadata.name
                const c = committed[name]
                const allocCpu = parseQty(n.status?.allocatable?.cpu)
                const allocMem = parseQty(n.status?.allocatable?.memory)
                return {
                  name,
                  ready: ready?.status === 'True',
                  readyStatus: ready?.status ?? 'Unknown',
                  unschedulable: n.spec?.unschedulable === true,
                  taints: (n.spec?.taints ?? []).map((t) => `${t.key}=${t.value ?? ''}:${t.effect}`),
                  allocatableCpu: n.status?.allocatable?.cpu ?? null,
                  allocatableMem: n.status?.allocatable?.memory ?? null,
                  committed: c
                    ? {
                        pods: c.pods,
                        requestsCpuPercent: pct(c.requestsCpu, allocCpu),
                        requestsMemPercent: pct(c.requestsMem, allocMem),
                      }
                    : { pods: 0, requestsCpuPercent: 0, requestsMemPercent: 0 },
                  dsPods: dsByNode[name] ?? 0,
                  pods: c?.pods ?? 0,
                }
              }),
              // 触顶时明示口径（F5-P3）：committed/dsPods 按截断集算，不报等于谎称全量
              ...(podsRes.truncated ? { note: 'Pod 清单触分页上限（80×500），committed/DS 计数按截断集计算，实际更高' } : {}),
            }
          }
          const name = params.name
          const base = `/api/v1/nodes/${encodeURIComponent(name)}`
          let nodeMetricsErr = ''
          const [node, podsRes, eventsRes, metrics, podMetrics] = await Promise.all([
            /** @type {Promise<K8sNode>} */ (get(cluster(), base, signal)),
            /** @type {Promise<{ items: K8sPod[] }>} */ (
              list(cluster(), '/api/v1/pods', { fieldSelector: `spec.nodeName=${name},status.phase!=Succeeded` }, signal)
            ),
            /** @type {Promise<{ items: Array<{ type?: string; reason?: string; message?: string; lastTimestamp?: string; eventTime?: string; count?: number }> }>} */ (
              list(cluster(), '/api/v1/events', { fieldSelector: `involvedObject.kind=Node,involvedObject.name=${name}` }, signal)
            ),
            // metrics 缺失是常态（metrics-server 未装）：失败置 null，不让整个 view 失败；
            // F30-P3:非 404 失败原因记下，note 区分「未安装」与「RBAC/网络失败」
            listNodeMetrics(cluster(), signal).catch((e) => {
              if (signal?.aborted) throw e
              nodeMetricsErr = e instanceof Error ? e.message : String(e)
              return null
            }),
            listPodMetrics(cluster(), undefined, signal).catch(() => null),
          ])
          const allocCpu = parseQty(node.status?.allocatable?.cpu)
          const allocMem = parseQty(node.status?.allocatable?.memory)
          // F22-P2:曾再经 committedByNode 拉满整集群 Pod(80×500 分页)只为索引
          // [name],与上面 fieldSelector 已拿到的本节点 podsRes 重复——node_list
          // 路径(F4-P3)同款迁移本支漏网;本节点 podsRes 直接喂同一聚合。
          // 原 agg 累加为半截重构死变量(全文件零读取),一并删
          const c = committedFromPods(/** @type {K8sPod[]} */ (/** @type {unknown} */ (podsRes.items)))[name]
          const podRows = podsRes.items.map((p) => {
            const r = podRequests(p)
            const cs = /** @type {Array<{ ready?: boolean; restartCount?: number }>} */ (
              /** @type {any} */ (p.status)?.containerStatuses ?? []
            )
            return {
              name: p.metadata.name,
              namespace: p.metadata.namespace ?? null,
              phase: p.status?.phase ?? 'Unknown',
              requestsCpu: fmtCpuQty(r.requests.cpu),
              requestsMem: fmtMemQty(r.requests.memory),
              ready: `${cs.filter((x) => x.ready).length}/${cs.length}`,
              restarts: cs.reduce((n2, x) => n2 + (x.restartCount ?? 0), 0),
            }
          })
          const nodeMetric = (metrics ?? []).find((m) => m.metadata.name === name)
          const cpuU = parseQty(nodeMetric?.usage?.cpu)
          const memU = parseQty(nodeMetric?.usage?.memory)
          /** @type {{ cpuPercent: number | null; memoryPercent: number | null; cpu: string; memory: string; topPods: Array<{ name: string; namespace: string | null; cpu: string; memory: string }> } | null} */
          let metricBlock = null
          if (nodeMetric) {
            const top = (podMetrics ?? [])
              .filter((p) => {
                // podMetrics 是跨 ns 全量：用已知的本节点 pod 名单收窄（无 nodeName 字段可靠可用）
                const key = `${p.metadata.namespace}/${p.metadata.name}`
                return podsRes.items.some((x) => `${x.metadata.namespace}/${x.metadata.name}` === key)
              })
              .map((p) => {
                let cpu = 0
                let mem = 0
                for (const ct of p.containers ?? []) {
                  cpu += parseQty(ct.usage?.cpu) ?? 0
                  mem += parseQty(ct.usage?.memory) ?? 0
                }
                return { name: p.metadata.name, namespace: p.metadata.namespace ?? null, cpuRaw: cpu, memRaw: mem, cpu: fmtCpuQty(cpu), memory: fmtMemQty(mem) }
              })
              .sort((a, b) => b.cpuRaw - a.cpuRaw)
              .slice(0, 5)
              .map(({ cpuRaw: _c, memRaw: _m, ...r }) => r)
            metricBlock = {
              cpu: fmtCpuQty(cpuU),
              memory: fmtMemQty(memU),
              cpuPercent: pct(cpuU, allocCpu),
              memoryPercent: pct(memU, allocMem),
              topPods: top,
            }
          }
          const readyCond = (node.status?.conditions ?? []).find((cd) => cd.type === 'Ready')
          // F6-P3:曾两处各写一个 note 键——metrics 缺失分支后写覆盖前写,
          // 「截断集冒充全量」最需要告警的组合(无 metrics-server + Pod 触分页上限)反而静默
          /** @type {string[]} */
          const viewNotes = []
          // F26-P3:「metrics-server 不可用」与「服务端正常但本节点无采样」是两个
          // 病因——后者（刚 join/kubelet 未上报,恰是 NotReady 关键信号）曾被统一定性
          // 成前者,指错了处方
          if (!metricBlock)
            viewNotes.push(
              nodeMetricsErr
                ? `metrics.k8s.io 读取失败（${nodeMetricsErr.slice(0, 100)}）——可能是 RBAC/网络而非未安装，已用承诺水位`
                : metrics === null
                  ? 'metrics-server 未注册（API 组 404），已用承诺水位'
                  : 'metrics-server 无本节点采样（未上报/刚加入），已用承诺水位',
            )
          // F30-P3:node 级有采样但 pod 级整表缺失曾是静默空洞——topPods 空数组
          // 被读成「本节点没有 Pod」；缺失必须自报
          if (metricBlock && podMetrics === null) viewNotes.push('Pod 级实时用量不可得（metrics.k8s.io pods），topPods 缺省——不代表本节点无 Pod')
          return {
            name,
            ...(viewNotes.length ? { note: viewNotes.join('；') } : {}),
            ready: readyCond?.status === 'True',
            conditions: (node.status?.conditions ?? []).map((cd) => ({
              type: cd.type,
              status: cd.status,
              reason: cd.reason ?? null,
              message: cd.message?.slice(0, 200) ?? null,
              lastHeartbeat: cd.lastHeartbeatTime ?? null,
            })),
            // lastHeartbeat 稳态下持续刷新，「就绪时长」恒显示刚刚；翻转时刻才是语义（F3-P3）
            readySince: readyCond?.lastTransitionTime ?? node.metadata.creationTimestamp ?? null,
            nodeInfo: node.status?.nodeInfo ?? null,
            addresses: node.status?.addresses ?? [],
            capacity: node.status?.capacity ?? null,
            allocatable: node.status?.allocatable ?? null,
            unschedulable: node.spec?.unschedulable === true,
            taints: (node.spec?.taints ?? []).map((t) => `${t.key}=${t.value ?? ''}:${t.effect}`),
            committed: {
              pods: c?.pods ?? 0,
              requestsCpu: fmtCpuQty(c?.requestsCpu ?? 0),
              requestsMem: fmtMemQty(c?.requestsMem ?? 0),
              limitsCpu: fmtCpuQty(c?.limitsCpu ?? 0),
              limitsMem: fmtMemQty(c?.limitsMem ?? 0),
              requestsCpuPercent: pct(c?.requestsCpu ?? null, allocCpu),
              requestsMemPercent: pct(c?.requestsMem ?? null, allocMem),
              limitsCpuPercent: pct(c?.limitsCpu ?? null, allocCpu),
              limitsMemPercent: pct(c?.limitsMem ?? null, allocMem),
            },
            metrics: metricBlock,
            pods: podRows,
            warningEvents: eventsRes.items
              .filter((e) => e.type === 'Warning')
              // 最近 N 条必须先排序（F3-P3）：apiserver 不保证 events 按时间返回，
              // 未排序 slice(-10) 拿到的是「随机 10 条」而非最近
              .sort((a, b) => String(b.lastTimestamp ?? b.eventTime ?? '').localeCompare(String(a.lastTimestamp ?? a.eventTime ?? '')))
              .slice(0, 10)
              .map((e) => ({ reason: e.reason, message: e.message?.slice(0, 200), count: e.count ?? 1, last: e.lastTimestamp ?? null })),
          }
        })
        return result(data)
      },
    },

    drain: {
      label: '驱逐节点 Pod',
      description:
        '驱逐（drain）某节点上的 Pod（写操作，直接生效！）：cordon（spec.unschedulable=true）→ 逐个通过 Eviction API 驱逐。PDB 尊重是默认行为：disruptionsAllowed<=0 或被 429 拒绝的 Pod 进 blocked 列表、绝不硬删。自动跳过 Succeeded/Failed Pod 与 DaemonSet 管理的 Pod（skippedDs）。**不自动 uncordon**（对齐 kubectl drain 语义），恢复调度需另行 patch unschedulable=false。务必先 dryRun=true 看驱逐清单（wouldEvict/blocked），确认影响后再执行；namespaces 可收窄到指定命名空间。gracePeriodSeconds 缺省由 API 决定；timeoutSeconds（缺省 60）为等待 Pod 消失的总预算。',
      parameters: Type.Object({
        node: Type.String({ description: '节点名' }),
        dryRun: Type.Optional(Type.Boolean({ description: 'true = 只列驱逐清单，不 cordon 不驱逐' })),
        namespaces: Type.Optional(Type.Array(Type.String(), { description: '仅驱逐这些命名空间的 Pod；缺省全部命名空间' })),
        gracePeriodSeconds: Type.Optional(Type.Number({ description: '驱逐宽限期（秒），缺省由 API 决定' })),
        timeoutSeconds: Type.Optional(Type.Number({ minimum: 5, maximum: 600, description: '等待 Pod 消失的总预算（秒），缺省 60' })),
      }),
      /**
       * @param {string} _toolCallId
       * @param {{ node: string; dryRun?: boolean; namespaces?: string[]; gracePeriodSeconds?: number; timeoutSeconds?: number }} params
       * @param {AbortSignal | undefined} signal
       */
      async execute(_toolCallId, params, signal) {
        const timeoutSeconds = params.timeoutSeconds ?? 60
        const data = await safe(async () => {
          // 确认节点存在（顺带留个 cordoned 前的状态快照），不存在直接抛错
          await get(cluster(), `/api/v1/nodes/${encodeURIComponent(params.node)}`, signal)
          const { items } = /** @type {{ items: K8sPod[] }} */ (
            await list(cluster(), '/api/v1/pods', { fieldSelector: `spec.nodeName=${params.node}` }, signal)
          )
          /** @type {K8sPod[]} */ const skippedDs = []
          /** @type {K8sPod[]} */ const targets = []
          for (const p of items) {
            const phase = p.status?.phase
            if (phase === 'Succeeded' || phase === 'Failed') continue
            if ((p.metadata.ownerReferences ?? []).some((o) => o.kind === 'DaemonSet')) {
              skippedDs.push(p)
              continue
            }
            if (params.namespaces?.length && !params.namespaces.includes(p.metadata.namespace ?? '')) continue
            targets.push(p)
          }
          // 每 ns 拉一次 PDB（list 不支持跨 ns 按 selector 匹配 pod，只能在候选 PDB 里逐个 match）
          /** @type {Array<{ ns: string; name: string; selector: Record<string, string> | null; expressions: Array<{ key: string; operator: string; values?: string[] }>; allowed: number }>} */
          const pdbs = []
          /** @param {K8sPod} p @returns {{ name: string; allowed: number } | null} */
          const blockingPdb = (p) => {
            const labels = /** @type {Record<string, string>} */ (
              /** @type {any} */ (p.metadata).labels ?? {}
            )
            for (const pdb of pdbs) {
              if (pdb.ns !== p.metadata.namespace) continue
              // k8s LabelSelector 语义（F4-P3）：selector 缺失/空对象=匹配本 ns 全部 Pod
              // （此前当「不匹配」，drain dryRun 把必被挡的 Pod 列进 wouldEvict）；
              // matchExpressions 必须求值，只有 matchLabels 的 PDB 不再被忽略
              // matchLabels 部分：空/缺失 selector 不在此判（下面 expressions 一并处理）
              const matchLabels = !pdb.selector || Object.entries(pdb.selector).every(([k, v]) => labels[k] === v)
              if (!matchLabels) continue
              const exprHit = pdb.expressions.every((e) => {
                const lv = labels[e.key]
                const vals = e.values ?? []
                switch (e.operator) {
                  case 'In': return lv !== undefined && vals.includes(lv)
                  case 'NotIn': return lv === undefined || !vals.includes(lv)
                  case 'Exists': return lv !== undefined
                  case 'DoesNotExist': return lv === undefined
                  default: return true
                }
              })
              if (exprHit && pdb.allowed <= 0) return { name: pdb.name, allowed: pdb.allowed }
            }
            return null
          }
          const nsScope = params.namespaces?.length
            ? params.namespaces
            : [...new Set(targets.flatMap((p) => (p.metadata.namespace ? [p.metadata.namespace] : [])))]
          /** F30-P2:PDB 读取失败的 ns——403/429/500/超时 ≠「无 PDB」，dryRun 不许据缺数放行 @type {string[]} */
          const pdbFailedNs = []
          await Promise.all(
            nsScope.map(async (ns) => {
              try {
                const r = /** @type {{ items: Array<{ metadata: { name: string; namespace?: string }; spec?: { selector?: { matchLabels?: Record<string, string>; matchExpressions?: Array<{ key: string; operator: string; values?: string[] }> } }; status?: { disruptionsAllowed?: number } }> }} */ (
                  await list(cluster(), `/apis/policy/v1/namespaces/${encodeURIComponent(ns)}/poddisruptionbudgets`, {}, signal)
                )
                for (const b of r.items) {
                  pdbs.push({
                    ns: b.metadata.namespace ?? ns,
                    name: b.metadata.name,
                    selector: b.spec?.selector?.matchLabels ?? null,
                    expressions: b.spec?.selector?.matchExpressions ?? [],
                    allowed: b.status?.disruptionsAllowed ?? 0,
                  })
                }
              } catch (e) {
                if (signal?.aborted) throw e
                // policy/v1 整 ns 读失败：404=老集群无此 API（Eviction 429 兜底，可当无 PDB）；
                // 403/429/5xx 是缺数——记账并在结果点名，「PDB 通过」不许覆盖没证明的 ns
                if (!(e instanceof BackendError && e.status === 404)) pdbFailedNs.push(ns)
              }
            }),
          )

          if (params.dryRun) {
            /** @type {Array<{ pod: string; pdb: string; reason: string }>} */ const blocked = []
            /** @type {Array<{ pod: string; namespace: string }>} */ const wouldEvict = []
            for (const p of targets) {
              const pod = `${p.metadata.namespace}/${p.metadata.name}`
              const b = blockingPdb(p)
              if (b) blocked.push({ pod, pdb: `${p.metadata.namespace}/${b.name}`, reason: `disruptionsAllowed=${b.allowed}` })
              else wouldEvict.push({ pod, namespace: p.metadata.namespace ?? '' })
            }
            return {
              dryRun: true,
              wouldCordon: true,
              node: params.node,
              wouldEvict,
              blocked,
              skippedDs: skippedDs.map((p) => `${p.metadata.namespace}/${p.metadata.name}`),
              // F30-P2:403/429/5xx 读不到 PDB 的 ns 显式落字段——wouldEvict 含「PDB 未核」
              // 的 Pod 时模型曾据「blocked 空」断言驱逐全安全，实际 Eviction 429 当场被拒
              ...(pdbFailedNs.length ? { pdbUnverifiedNamespaces: pdbFailedNs } : {}),
              note:
                'dryRun：未 cordon 未驱逐。PDB 尊重是默认行为：blocked 中的 Pod 驱逐会被拒。执行时节点会先被 cordon 且不自动 uncordon（kubectl drain 语义），恢复调度需 patch unschedulable=false。' +
                (pdbFailedNs.length
                  ? `注意：${pdbFailedNs.join('、')} 的 PDB 读取失败（RBAC/限流/超时），这些 ns 未做 PDB 预检——wouldEvict 不代表驱逐一定成功，真实驱逐仍由 Eviction API 按 PDB 拦截。`
                  : ''),
            }
          }

          // cordon：merge patch（Node 无 strategic 语义差异，unschedulable 是标量）
          /** @type {{ status: number; body: unknown }} */
          let cordon
          try {
            cordon = await request(cluster(), 'PATCH', `/api/v1/nodes/${encodeURIComponent(params.node)}`, {
              body: { spec: { unschedulable: true } },
              contentType: 'application/merge-patch+json',
              signal: writeSignal(signal),
            })
          } catch (e) {
            // G-3 同族（F41Exec 四轮附带）：30s 到点 PATCH 很可能已被 apiserver 受理
            // （丢的是响应不是写）——裸 timeout 文案不提「节点可能已 cordon」，
            // cordoned/note 全不产出、审计无条目，节点带 unschedulable 沉默悬着
            if (!signal?.aborted && isWriteTimeout(e)) {
              throw new Error(
                'cordon 请求 30s 超时中断：PATCH 可能已被 apiserver 受理（节点可能已 cordon）。先用 node_view 复查 spec.unschedulable，必要时 patch 回 false，再重发 drain',
              )
            }
            throw e
          }
          const { status: cordonStatus, body: cordonBody } = cordon
          if (cordonStatus >= 300) {
            const b = cordonBody && typeof cordonBody === 'object' ? /** @type {{ message?: string }} */ (cordonBody) : {}
            throw new Error(typeof b.message === 'string' ? b.message : `cordon 失败（HTTP ${cordonStatus}）`)
          }

          /** @type {string[]} */ const evicted = []
          /** @type {Array<{ pod: string; pdb?: string; reason: string }>} */ const blocked = []
          /** @type {Array<{ pod: string; reason: string }>} */ const failed = []
          // G-2:预算跳过 ≠ 尝试失败——进 failed 会被 attempted 计入，notAttempted
          // 少报、note 落成功分支，与干净排空逐字相同（F24-P2 病灶回归形状）
          /** @type {string[]} */ const phaseSkipped = []
          let abortedInFlight = false
          // F41-6:驱逐阶段总预算 5min——单发 Eviction POST 已由 writeSignal 夹到
          // ≤30s,但黑洞后端 × Pod 数串行仍会数十分钟结果不可见(节点已 cordon)。
          const evictPhaseDeadline = Date.now() + 300_000
          for (const p of targets) {
            // 逐 Pod Eviction 必须 per-pod 容错（F2-P2）：cordon 已落地，中途网络错/取消
            // 若裸逃到 safe()，evicted/blocked/failed 全清单丢失、审计 changed 判 false——
            // 已 cordon + 已驱逐若干 Pod 却零条目，AI 转述「drain 失败」
            if (signal?.aborted) break
            const pod = `${p.metadata.namespace}/${p.metadata.name}`
            if (Date.now() > evictPhaseDeadline) {
              phaseSkipped.push(pod)
              continue
            }
            const b = blockingPdb(p)
            if (b) {
              blocked.push({ pod, pdb: `${p.metadata.namespace}/${b.name}`, reason: `disruptionsAllowed=${b.allowed}` })
              continue
            }
            try {
            // 宽限期走 Eviction.deleteOptions（k8s Eviction 契约），不是 query
            const { status, body } = await request(
              cluster(),
              'POST',
              `/apis/policy/v1/namespaces/${encodeURIComponent(p.metadata.namespace ?? 'default')}/pods/${encodeURIComponent(p.metadata.name)}/eviction`,
              {
                body: {
                  apiVersion: 'policy/v1',
                  kind: 'Eviction',
                  metadata: { name: p.metadata.name, namespace: p.metadata.namespace },
                  ...(params.gracePeriodSeconds != null
                    ? { deleteOptions: { gracePeriodSeconds: params.gracePeriodSeconds } }
                    : {}),
                },
                signal: writeSignal(signal),
              },
            )
            if (status < 300) evicted.push(pod)
            else if (status === 429) {
              const msg = body && typeof body === 'object' ? /** @type {{ message?: string }} */ (body).message : undefined
              blocked.push({ pod, reason: typeof msg === 'string' ? msg.slice(0, 200) : 'Eviction API 拒绝（PDB 预算不足）' })
            } else if (status === 404) {
              // 404 不许直接下结论（F4-P3）：policy/v1 未注册的 404 也带 reason:'NotFound'，
              // 与「该 Pod 不存在」同形——GET 复核 Pod 真没了才算驱逐成功
              try {
                await get(cluster(), `/api/v1/namespaces/${encodeURIComponent(p.metadata.namespace ?? '')}/pods/${encodeURIComponent(p.metadata.name)}`, signal)
                failed.push({ pod, reason: 'Eviction 404 但 Pod 仍存在（集群可能未注册 policy/v1），未执行驱逐' })
              } catch (e) {
                if (e instanceof BackendError && e.status === 404) evicted.push(pod)
                else failed.push({ pod, reason: `Eviction 404 且复核 Pod 状态失败：${e instanceof Error ? e.message.slice(0, 160) : String(e)}` })
              }
            }
            else {
              const msg = body && typeof body === 'object' ? /** @type {{ message?: string }} */ (body).message : undefined
              failed.push({ pod, reason: typeof msg === 'string' ? msg.slice(0, 200) : `HTTP ${status}` })
            }
            } catch (e) {
              // 网络错/5xx 抛异常：记该 Pod 失败继续下一个；abort 则带已完成清单出循环
              if (signal?.aborted) {
                // F25-P3:Eviction 在途被 abort——请求早已发出（apiserver 通常已
                // 受理），直接 break 会让该 Pod 落进 notAttempted 差集，返回体
                // 「尚未发出驱逐、仍在运行」双重不实；单独归类，等待循环口径不变
                failed.push({ pod, reason: '中止时驱逐请求已发出、结果未确认（apiserver 可能已受理，用 node_view 复查）' })
                // F26-P2:在途 abort 独立成态——单 Pod/全已尝试现场 notAttempted 与
                // remaining 皆空,abortedEarly 判 false,note 与「干净排空」逐字相同,
                // e25be84 修的病灶就此回归（当时 note 至少明说「收到中止」）
                abortedInFlight = true
                break
              }
              // G-3:writeSignal 的 30s 自持超时是非用户 abort——落通用 e.message
              // （"This operation was aborted"）丢了「请求已发出、apiserver 可能已受理」
              // 的 F25-P3 口径，会被转述成确定的「驱逐失败」
              failed.push({
                pod,
                reason: isWriteTimeout(e)
                  ? 'Eviction 请求 30s 超时中断（请求已发出、apiserver 可能已受理，用 node_view 复查）'
                  : e instanceof Error ? e.message.slice(0, 200) : String(e),
              })
            }
          }

          // 等 evicted 消失：轮询 get 404，总预算 timeoutSeconds 均摊到每 500ms 一轮。
          // abort 必须出循环（F1-P2）：否则 get 抛 AbortError 被下 catch 判「仍存在」，
          // 空转满 timeoutSeconds 还把「探针被取消」谎报成「驱逐超时」；session.abort()
          // 等 idle 也一起挂住（pi waitForIdle）
          const deadline = Date.now() + timeoutSeconds * 1000
          /** @type {string[]} */ let remaining = [...evicted]
          while (remaining.length > 0 && Date.now() < deadline && !signal?.aborted) {
            const checked = await Promise.all(
              remaining.map(async (pod) => {
                const [ns, n] = pod.split('/')
                if (!ns || !n) return true
                if (signal?.aborted) return false
                // F35-P3:探测 get 自持剩余额度——黑洞上游让 Promise.all 卡死单拍,
                // timeoutSec 只在轮次边界判被击穿(wait_rollout 同型修法)。超时按
                // 「未证实消失」计(非 404 分支),循环 deadline 收口,不虚报排空
                const left = deadline - Date.now()
                if (left <= 0) return false
                const tickSig = signal ? AbortSignal.any([signal, AbortSignal.timeout(left)]) : AbortSignal.timeout(left)
                try {
                  await get(cluster(), `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(n)}`, tickSig)
                  return false // 仍存在
                } catch (e) {
                  // 仅 404 算已消失：403/5xx/网络超时是探测失败，不能虚报驱逐成功
                  return e instanceof BackendError && e.status === 404
                }
              }),
            )
            remaining = remaining.filter((_, i) => !checked[i])
            if (remaining.length > 0 && Date.now() < deadline && !signal?.aborted) {
              // sleep 不超预算剩余且随 abort 早醒（复用与 gate 同源的 sleep(ms, signal)）
              await sleep(Math.min(500, Math.max(50, deadline - Date.now())), signal)
            }
          }
          // abort 出循环 ≠ 驱逐超时：语义分开，note 不许谎报病因
          // F24-P2:abort 早于首个驱逐落地时 evicted=[]⇒remaining=[]——旧判据
          // 要求 remaining>0，中止现场与「干净排空」返回体逐字相同（节点已
          // cordon、Pod 全在、三清单全空、note 成功口径，模型只能报排空完成）。
          // 差集=从未尝试的 targets，并入 abortedEarly 判据与返回体
          const attempted = new Set([
            ...evicted,
            ...blocked.map((b) => b.pod),
            ...failed.map((f) => f.pod),
          ])
          const notAttempted = targets.filter((p) => !attempted.has(`${p.metadata.namespace}/${p.metadata.name}`))
          const abortedEarly = signal?.aborted === true && (remaining.length > 0 || notAttempted.length > 0 || abortedInFlight)
          return {
            cordoned: true,
            node: params.node,
            evicted,
            blocked,
            skippedDs: skippedDs.map((p) => `${p.metadata.namespace}/${p.metadata.name}`),
            failed,
            remaining,
            timedOut: remaining.length > 0 && !abortedEarly,
            uncordoned: false,
            // F24-P2:未发出驱逐的 Pod 必须进清单（键缺省=无此项，成功形态不变）
            ...(notAttempted.length ? { notAttempted: notAttempted.map((p) => `${p.metadata.namespace}/${p.metadata.name}`) } : {}),
            note: abortedEarly && notAttempted.length > 0
              ? `收到中止：${notAttempted.length} 个 Pod 尚未发出驱逐（notAttempted，节点已 cordon 但它们仍在运行），其余见各清单；继续排空请重发 drain 或 node_view 复查`
              : abortedEarly && remaining.length > 0
                ? `收到中止，停止等待 ${remaining.length} 个 Pod 消失（驱逐已发出，不代表驱逐失败；可稍后用 node_view 复查）`
                : abortedEarly
                  ? '收到中止：已发出的驱逐结果未确认（见 failed 清单），节点已 cordon 但排空未完成；用 node_view 复查或重发 drain'
                  : phaseSkipped.length > 0
                    ? `驱逐阶段预算（300s）耗尽：${phaseSkipped.length} 个 Pod 未发出 Eviction（见 notAttempted，节点已 cordon 且仍在运行）；重发 drain 继续排空`
                    : remaining.length > 0
                      ? `超时（${timeoutSeconds}s）仍有 ${remaining.length} 个 Pod 未消失，可稍后用 node_view 复查`
                    : '节点已 cordon 且不会自动 uncordon（kubectl drain 语义）；恢复调度用 patch_resource Node spec.unschedulable=false',
          }
        })
        return result(data)
      },
    },
  }
}

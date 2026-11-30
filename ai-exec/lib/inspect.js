// @ts-check
/**
 * 集群巡检报告（AI 从「问答」到「值班」）：一次并发全集群扫描，输出结构化异常清单，
 * 与上一次报告 diff（新增/恢复）。纯规则不吃 LLM——diagnose 已验证的判定口径的全集群版。
 * 报告 JSONL 追加（保留最近 REPORT_CAP 份，重写文件防膨胀）。
 */
import { X509Certificate } from 'node:crypto'
import { recordDaily } from './daily.js'
import { clusterCapacity } from './capacity.js'
import { existsSync, readFileSync } from 'node:fs'
import { writeAtomic } from './atomic.js'
import { join } from 'node:path'
import { list } from './k8s.js'
import { config } from './config.js'
import { parseQty } from './tools-helpers.js'

const REPORT_FILE = join(config.dataDir, 'reports.jsonl')
const REPORT_CAP = 20

/** 配额 Quantity 解析（F25-P3:第四份同族自写解析器退役——旧语法缺科学计数/
 * n/u/k/P/E/Pi/Ei，`memory:1e9`、`2Ei` 等合法记法静默归 0，配额高压不进巡检，
 * 与 capacity/node_view（e25be84 已统一）同屏打架。改喂 tools-helpers.parseQty
 * 单一口径；解析失败仍按 0 处理不误报压力 */
function parseQtyLoose(/** @type {string | number | undefined} */ v) {
  return v == null ? 0 : parseQty(String(v)) ?? 0
}

/** 出错维度不炸整份报告：记 notes，其余照常 */
async function attempt(/** @type {string} */ label, /** @type {() => Promise<any>} */ fn) {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, label, error: e instanceof Error ? e.message : String(e) }
  }
}

/** @param {unknown} v */
function items(/** @type {any} */ v) {
  return Array.isArray(v?.items) ? v.items : []
}

/**
 * @param {string} cluster
 * @param {AbortSignal} [signal]
 */
export async function buildClusterReport(cluster, signal) {
  /**
   * 分页全量（limit=500 + continue）：大集群 pods/events 一次全量 list 是数百 MB 响应
   * （10k pods × 含 managedFields 的序列化），容器 OOM/超时风险；500 页片轮转把
   * 单请求压到 MB 级。PAGE_CAP 防 continue 死循环（对象数上限 4 万/维度，远超即截断）。
   */
  const PAGE = '500'
  const PAGE_CAP = 80
  /** @param {string} path @param {Record<string,string>} [extra] @param {(item: any) => any} [mapItem] 页内即时投影：大对象（如 secrets 全表 data）不许整页驻留 */
  const listAll = async (path, extra, mapItem) => {
    /** @type {any[]} */
    const out = []
    /** @type {string|undefined} */
    let cont
    for (let i = 0; i < PAGE_CAP; i++) {
      const res = await list(cluster, path, { limit: PAGE, ...(extra ?? {}), ...(cont ? { continue: cont } : {}) }, signal)
      const page = items(res)
      // F30-P3:mapItem 在 push 前逐页瘦身——secrets 全量表（dockerconfig/bundle/对象 blob
      // 的 base64 data）整份驻留只为筛 5% 的 tls 证书，大集群内存峰值×N 维交叠
      out.push(...(mapItem ? page.map(mapItem) : page))
      cont = /** @type {{ metadata?: { continue?: string } }} */ (/** @type {unknown} */ (res))?.metadata?.continue || undefined
      if (!cont) break
    }
    if (cont) listAllTruncated.add(path) // 触顶仍有 continue：大集群漏报必须显式，不许无声
    return out
  }
  const listAllTruncated = new Set()
  /** 截断段结构化落字段：UI 消费字段而非对 note 自由文案做子串匹配（措辞一改告警就静默消失） */
  const truncatedSections = []
  /** entry.key=处置键单一真源（findingKey 同函数产出）：前端两份手写镜像键格式的历史结束 */
  /** @param {() => Promise<any[]>} fn */
  const attemptAll = (/** @type {string} */ label, fn) => attempt(label, async () => ({ items: await fn() }))
  const [deps, sts, ds, jobs, cron, pods, nodes, events, quotas, secrets] = await Promise.all([
    attemptAll('deployments', () => listAll('/apis/apps/v1/deployments')),
    attemptAll('statefulsets', () => listAll('/apis/apps/v1/statefulsets')),
    attemptAll('daemonsets', () => listAll('/apis/apps/v1/daemonsets')),
    attemptAll('jobs', () => listAll('/apis/batch/v1/jobs')),
    attemptAll('cronjobs', () => listAll('/apis/batch/v1/cronjobs')),
    attemptAll('pods', () => listAll('/api/v1/pods')),
    attemptAll('nodes', () => listAll('/api/v1/nodes')),
    // Warning 服务端过滤：events 无过滤全量拉（5 万+条）只为客户端筛 type，纯浪费
    attemptAll('events', () => listAll('/api/v1/events', { fieldSelector: 'type=Warning' })),
    // 合规面两段：安全周检此前只能口头问 AI（答案不 diff/不可处置/不进交接）
    attemptAll('resourcequotas', () => listAll('/api/v1/resourcequotas')),
    // secrets 的 type 不在服务端可过滤字段集：客户端筛；RBAC 不给 list 时 attempt 降级 note（无权限≠没证书）
    attemptAll('tls-secrets', () =>
      listAll('/api/v1/secrets', undefined, (s) => ({
        metadata: s.metadata,
        type: s.type,
        ...(s.type === 'kubernetes.io/tls' && s.data?.['tls.crt'] ? { data: { 'tls.crt': s.data['tls.crt'] } } : {}),
      }))),
  ])
  /** @type {string[]} */
  const notes = []
  // F18-P2:失败维度 → 受影响 section 的显式映射——单维 429/500 的残缺报告仍会
  // 落盘（只有全维失败才整份拒收）,若不点名降级段,段内存量异常会被 diff 说成
  // 「已恢复」、下轮恢复再计「新增」触发 webhook 假叫修。degradedSections 与
  // truncatedSections 同型随报告落盘,diff 两侧据此排除。
  // F20-P1:键=attemptAll 的 label 实值(deployments/statefulsets/…非变量名)——
  // 曾用变量名 deps/sts/ds/cron/quotas/secrets 作键,`?? []` 把 6/10 维度的降级
  // 静默吞掉,unready-workloads(最大段/唯一 CRIT)三个来源维全部零保护、
  // 假恢复/假叫修实测复现。失配由 drift.test.js 静态闸拦(label==键、值==段 id),
  // 不再靠本注释口头约定。
  /** @type {Set<string>} */
  const degraded = new Set()
  let dimsFailed = 0
  for (const x of [deps, sts, ds, jobs, cron, pods, nodes, events, quotas, secrets]) {
    if (!x.ok && 'label' in x) {
      const dim = x.label
      notes.push(`${dim}: ${'error' in x ? x.error : '?'}`)
      if (dim) for (const s of DIM_SECTIONS[dim] ?? []) degraded.add(s)
      dimsFailed++
    }
  }
  for (const t of listAllTruncated) {
    notes.push(`${t}: 超过 ${80 * 500} 对象上限，仅扫描前部分`)
    truncatedSections.push(t)
  }
  /** 段级截断显式落 note：61 个未就绪时「与上次相同」可能是假象 */
  const truncNote = (/** @type {string} */ section, /** @type {number} */ total, /** @type {number} */ cap) => {
    if (total > cap) {
      notes.push(`${section}: 共 ${total} 条，仅显示前 ${cap}（diff 同样只覆盖已显示部分）`)
      truncatedSections.push(section)
    }
  }
  const meta = (/** @type {any} */ o) => ({
    ns: o?.metadata?.namespace ?? '',
    name: o?.metadata?.name ?? '?',
    // conditions 最近转态时间：前端「处置是否作废（=复发）」的唯一判据源，首页/巡检共用
    lt: (o?.status?.conditions ?? []).map((/** @type {any} */ c) => c.lastTransitionTime ?? '').sort().pop() || '',
  })
  /** @param {any} o @returns {string|null} */
  const stuckCause = (o) => {
    const cs = o?.status?.conditions ?? []
    const bad =
      cs.find((/** @type {any} */ c) => c.type === 'Progressing' && c.status === 'False') ??
      cs.find((/** @type {any} */ c) => c.type === 'Failed' && c.status === 'True') ??
      cs.find((/** @type {any} */ c) => c.type === 'Available' && c.status === 'False')
    return bad?.message || bad?.reason || null
  }

  // 工作负载就绪比（与首页表同口径）
  /** @type {{ns:string,name:string,kind:string,ready:string,cause:(string|null)}[]} */
  const unready = []
  /**
   * 滚动豁免/停滞时效（与首页 chip 同判据同常量，两侧各 10min——改一处必改另一处）。
   * 信号锚定：og 在控制器消费 spec 后秒级追平，真·滚动在途的持续信号是
   * updatedReplicas 未达期望（og 滞后仅作补充窗口）；Progressing 未红且 <10min → 在途不报。
   * @param {any} o @param {boolean} [isDS]
   */
  const rollingGrace = (/** @type {any} */ o, isDS) => {
    const st = o.status ?? {}
    const desired = isDS ? st.desiredNumberScheduled : o.spec?.replicas
    const updated = isDS ? st.updatedNumberScheduled : st.updatedReplicas
    const ogLag = o.metadata?.generation != null && st.observedGeneration != null && st.observedGeneration < o.metadata.generation
    const inFlight = (desired != null && desired > 0 && (updated ?? 0) < desired) || ogLag
    if (!inFlight) return { lag: false, skip: false, note: null }
    const prog = (st.conditions ?? []).find((/** @type {any} */ c) => c.type === 'Progressing')
    const since = prog?.lastUpdateTime ? Date.parse(prog.lastUpdateTime) : NaN
    const min = Number.isFinite(since) ? Math.round((Date.now() - since) / 60_000) : null
    if (min != null && min < 10 && !stuckCause(o)) return { lag: true, skip: true, note: null }
    return { lag: true, skip: false, note: min != null ? `滚动已进行 ${min} 分钟未收敛（新版本就绪不足）` : '新版本就绪不足/observedGeneration 滞后' }
  }
  /** @param {any} x @param {string} kind @param {(o:any)=>[string,boolean]} calc @param {boolean} [rollAware] */
  const scan = (x, kind, calc, rollAware) => {
    if (!x.ok) return
    for (const o of items(x.data)) {
      const [ready, ok] = calc(o)
      if (ok) continue
      if (rollAware) {
        const rg = rollingGrace(o, kind === 'DaemonSet')
        if (rg.skip) continue
        unready.push({ ...meta(o), kind, ready, cause: stuckCause(o) ?? rg.note })
        continue
      }
      unready.push({ ...meta(o), kind, ready, cause: stuckCause(o) })
    }
  }
  scan(deps, 'Deployment', (/** @type {any} */ o) => {
    const d = o.spec?.replicas ?? 0
    const rdy = o.status?.readyReplicas ?? 0
    return [`${rdy}/${d}`, rdy >= d]
  }, true)
  scan(sts, 'StatefulSet', (/** @type {any} */ o) => {
    const d = o.spec?.replicas ?? 0
    const rdy = o.status?.readyReplicas ?? 0
    return [`${rdy}/${d}`, rdy >= d]
  }, true)
  scan(ds, 'DaemonSet', (/** @type {any} */ o) => {
    const d = o.status?.desiredNumberScheduled ?? 0
    const rdy = o.status?.numberReady ?? 0
    return [`${rdy}/${d}`, rdy >= d]
  }, true)

  /** 截断必须发生在稳定排序之后：API 返回序无保证，乱序截断的窗口漂移会被 diff 读成「新增/恢复」 */
  const byName = (/** @type {any} */ a, /** @type {any} */ b) =>
    `${a?.metadata?.namespace}/${a?.metadata?.name}`.localeCompare(`${b?.metadata?.namespace}/${b?.metadata?.name}`)
  const podList = pods.ok ? items(pods.data) : []
  const abnormalPodsAll = podList
    .filter((/** @type {any} */ p) => p.status?.phase && !['Running', 'Succeeded'].includes(p.status.phase))
    .sort(byName)
  truncNote('abnormal-pods', abnormalPodsAll.length, 30)
  const abnormalPods = abnormalPodsAll.slice(0, 30)
    .map((/** @type {any} */ p) => ({ ...meta(p), kind: 'Pod', phase: p.status.phase, reason: p.status.containerStatuses?.find((/** @type {any} */ c) => c.state?.waiting?.reason)?.state?.waiting?.reason ?? p.status.reason ?? '' }))

  const nodeList = nodes.ok ? items(nodes.data) : []
  const badNodes = []
  for (const /** @type {any} */ n of nodeList) {
    const conds = n.status?.conditions ?? []
    const notReady = conds.some((/** @type {any} */ c) => c.type === 'Ready' && c.status !== 'True')
    const pressures = conds.filter((/** @type {any} */ c) => ['MemoryPressure', 'DiskPressure', 'PIDPressure'].includes(c.type) && c.status === 'True').map((/** @type {any} */ c) => c.type)
    if (notReady || pressures.length) badNodes.push({ name: n.metadata?.name ?? '?', ready: !notReady, pressures: pressures.join(',') })
  }

  const evtList = events.ok ? items(events.data) : []
  /** @type {Map<string, {ns:string,kind:string,name:string,reason:string,count:number}>} */
  const warnTop = new Map()
  for (const /** @type {any} */ e of evtList) {
    if (e.type !== 'Warning') continue
    const key = `${e.involvedObject?.kind}/${e.involvedObject?.namespace}/${e.involvedObject?.name}|${e.reason}`
    const g = warnTop.get(key)
    if (g) g.count += e.count ?? 1
    else warnTop.set(key, { ns: e.involvedObject?.namespace ?? '', kind: e.involvedObject?.kind ?? '?', name: e.involvedObject?.name ?? '?', reason: e.reason ?? '?', count: e.count ?? 1 })
  }
  const warningsAll = [...warnTop.values()]
    .sort((a, b) => b.count - a.count || `${a.ns}/${a.name}`.localeCompare(`${b.ns}/${b.name}`))
  truncNote('warning-events', warningsAll.length, 12)
  const warnings = warningsAll.slice(0, 12)

  // CronJob 派生的 Job 键归一到 owner CronJob 名：实例名每小时全新，逐实例 ack 永远追不上排程（「认领」沦为摆设）
  // （F4-P2：曾只加前缀键仍含实例名，归一承诺没落地——每轮新键重新计 added 重新叫人）
  /** @param {any} j */
  const jobMeta = (/** @type {any} */ j) => {
    const owner = (j.metadata?.ownerReferences ?? []).find((/** @type {any} */ o) => o.kind === 'CronJob')
    const m0 = meta(j)
    return owner ? { ...m0, name: owner.name, instance: m0.name, kind: 'Job' } : m0
  }
  // F42-P2:「一次都没成功」漏掉并行 Job 永久失败分片(succeeded=1 且 Failed=True)
  // 与 failed=0 的 Failed=True——首页判红/diagnose 判 bad 而巡检两段无键:CRIT 不叫修、
  // 不能 ack、模型报告里不存在。Failed condition 是 k8s 权威判据，并集入列
  const jobFailed = (/** @type {any} */ j) =>
    ((j.status?.failed ?? 0) > 0 && !(j.status?.succeeded ?? 0)) ||
    (j.status?.conditions ?? []).some((/** @type {any} */ c) => c.type === 'Failed' && c.status === 'True')
  const failedJobsAll = (jobs.ok ? items(jobs.data) : [])
    .filter(jobFailed)
    .sort(byName)
  truncNote('failed-jobs', failedJobsAll.length, 15)
  const failedJobs = failedJobsAll
    .slice(0, 15)
    .map((/** @type {any} */ j) => ({ ...jobMeta(j), kind: 'Job', reason: j.status?.conditions?.find((/** @type {any} */ c) => c.type === 'Failed')?.reason ?? 'Failed' }))
  // 首页把「succeeded < desired」的 Job 一律判红（长时运行 Job 永远红），此前巡检无对应段：
  // 首页红项在巡检没有键、无法处置。补 running-jobs 让两套异常视图共用同一键空间。
  const runningJobsAll = (jobs.ok ? items(jobs.data) : [])
    .filter((/** @type {any} */ j) => {
      const desired = j.spec?.completions ?? 1
      const done = j.status?.succeeded ?? 0
      const complete = (j.status?.conditions ?? []).some((/** @type {any} */ c) => c.type === 'Complete' && c.status === 'True')
      // F42-P2:Failed=True 的 Job 归 failed-jobs 段（jobFailed 并集口径），running 不得
      // 双计——旧判据只看 failed 计数，Failed=True&&failed=0 的档从两段同时蒸发
      const failed = jobFailed(j)
      return !complete && !failed && done < desired && (j.status?.active ?? 0) > 0
    })
    .sort(byName)
  // F7-P3:同函数其余 6 段全带 truncNote,唯独这段触顶静默——第 16 条起永不进
  // diff 键空间（永不 added）,前端却按全量渲染（:70 自述不变量）
  truncNote('running-jobs', runningJobsAll.length, 15)
  const runningJobs = runningJobsAll
    .slice(0, 15)
    .map((/** @type {any} */ j) => ({ ...jobMeta(j), kind: 'Job', ready: `${j.status?.succeeded ?? 0}/${j.spec?.completions ?? 1}` }))
  const suspendedCrons = (cron.ok ? items(cron.data) : [])
    .filter((/** @type {any} */ c) => c.spec?.suspend === true)
    .map((/** @type {any} */ c) => ({ ...meta(c), kind: 'CronJob' }))

  // 证书到期：x509 notAfter ≤30 天（node 内建解析，不引依赖）；解析失败显式 note，坏证书不许静默跳过
  const tlsCerts = []
  if (secrets.ok) {
    let parseFail = 0
    for (const sec of items(secrets.data)) {
      if (sec.type !== 'kubernetes.io/tls') continue
      const crt = sec.data?.['tls.crt']
      if (!crt) continue
      try {
        const x = new X509Certificate(Buffer.from(crt, 'base64'))
        const validTo = new Date(x.validTo)
        const days = Math.floor((validTo.getTime() - Date.now()) / 86_400_000)
        if (days <= 30) tlsCerts.push({ e: { ...meta(sec), kind: 'Secret', reason: `${days < 0 ? `已过期 ${-days} 天` : `${days} 天后到期`}（${validTo.toISOString().slice(0, 10)}）` }, days })
      } catch {
        parseFail++
      }
    }
    if (parseFail > 0) notes.push(`tls-certs: ${parseFail} 个 TLS Secret 解析失败（未计入到期检查）`)
    tlsCerts.sort((a, b) => a.days - b.days)
  }
  // 配额压力：ResourceQuota 任一维度 used/hard ≥85%（合规周检的「配额面」，与 NsQuotaChip 同口径进可 diff 账）
  const quotaPressure = []
  if (quotas.ok) {
    for (const q of items(quotas.data)) {
      const hard = q.status?.hard ?? {}
      const used = q.status?.used ?? {}
      const hot = Object.keys(hard)
        .map((res) => {
          const h = parseQtyLoose(hard[res])
          const u = parseQtyLoose(used[res])
          if (!h) return null
          const pct = Math.round((u / h) * 100)
          return pct >= 85 ? `${res} ${pct}%` : null
        })
        .filter(Boolean)
      if (hot.length > 0) quotaPressure.push({ ...meta(q), kind: 'ResourceQuota', ready: hot.join(', ') })
    }
  }
  // 截断前必须稳定排序（F4-P3，:189 自立的不变量）：API 返回序漂移会让 diff 把
  // 窗口抖动读成 added/resolved，首页「+N」与处置键跟着抖
  quotaPressure.sort((a, b) => `${a.ns}/${a.name}`.localeCompare(`${b.ns}/${b.name}`))
  unready.sort((a, b) => `${a.ns}/${a.kind}/${a.name}`.localeCompare(`${b.ns}/${b.kind}/${b.name}`))
  const findings = [
    { id: 'unready-workloads', entries: (truncNote('unready-workloads', unready.length, 60), unready.slice(0, 60)) },
    { id: 'abnormal-pods', entries: abnormalPods },
    { id: 'node-issues', entries: badNodes },
    { id: 'warning-events', entries: warnings },
    { id: 'failed-jobs', entries: failedJobs },
    { id: 'running-jobs', entries: runningJobs },
    { id: 'suspended-crons', entries: suspendedCrons },
    { id: 'tls-certs-expiring', entries: (truncNote('tls-certs-expiring', tlsCerts.length, 30), tlsCerts.slice(0, 30).map((x) => x.e)) },
    { id: 'quota-pressure', entries: (truncNote('quota-pressure', quotaPressure.length, 30), quotaPressure.slice(0, 30)) },
  ]
  // 处置键挂回条目：前端（巡检行/首页 join）消费 e.key，不再各自镜像 findingKey 格式
  for (const f of findings) {
    for (const e of f.entries) e.key = findingKey(f, e)
  }
  return { generatedAt: new Date().toISOString(), cluster, findings, notes, truncatedSections, degradedSections: [...degraded], dimsFailed }
}

/**
 * 报告条目唯一键（diff 与处置共用；前端 dispKey 与本函数严格同构，改一侧必改另一侧）。
 * 对象级粒度：换失败原因仍算同一异常；**warning-events 段例外**——该段本就先按
 * kind/ns/name|reason 聚合，同对象每个 reason 一行，键必须同样带 reason，
 * 否则标记一行 = 同对象所有 Warning 一起被处置，且 reason 漂移时 diff 整段失真。
 */
export function findingKey(/** @type {{id:string}} */ f, /** @type {{ns?:string,name?:string,kind?:string,reason?:string}} */ e) {
  const extra = f.id === 'warning-events' ? `|${e.reason ?? ''}` : ''
  return `${f.id}/${e.ns ?? ''}/${e.kind ?? ''}/${e.name ?? ''}${extra}`
}

/**
 * 叫人段全集（webhook 判据）。与 findings 段 id、DIM_SECTIONS 值同族事实，
 * 收在段名的唯一真源模块；失配由 drift.test.js 拦——曾放 server.js 手抄，
 * 段改名会让 webhook 静默不叫（fail-open 且无人知）。
 */
export const CRIT_SECTIONS = ['node-issues', 'unready-workloads', 'abnormal-pods', 'failed-jobs']

/** 降级维度 → 受影响段（键=attemptAll label 实值；见 buildClusterReport F20-P1 注释与 drift.test.js） */
export const DIM_SECTIONS = /** @type {{ [dim: string]: string[] }} */ ({
  deployments: ['unready-workloads'],
  statefulsets: ['unready-workloads'],
  daemonsets: ['unready-workloads'],
  jobs: ['failed-jobs', 'running-jobs'],
  cronjobs: ['suspended-crons'],
  pods: ['abnormal-pods'], // F19-P2：running-jobs 纯由 jobs 数据计算（inspect.js runningJobsAll），不吃 pods——曾挂 pods 使数据完好的段被双向假报
  nodes: ['node-issues'],
  events: ['warning-events'],
  resourcequotas: ['quota-pressure'],
  'tls-secrets': ['tls-certs-expiring'],
})

/** 读上一份报告（最后一条），算新增/恢复 */
// F35-P3:落盘连续失败(只读挂载)时磁盘 prev 恒旧——diff.added 每轮重复同一组,
// 值班被同一异常反复叫修,且 /reports(读盘)与面板(内存返回)口径分叉而无人报
// (disposition.js 落盘布尔同型基线)。内存记每集群最后一份:磁盘比它旧就以它为基线,
// 失败事实同时经 persistError+console.error 显式化
const lastMemoryReport = new Map()

function diffWithLast(/** @type {any} */ report) {
  // F16-P3:文件缺失=空文件同路径（lines=[]→hasPrev:false、added=全部）——旧早退
  // 返回 added:[] 与「文件存在但无本集群条目」的 fall-through（added=全部）口径
  // 相反,同一「首巡」状态两答案:recordDaily 首日并集一空一满、AI 拿到的 diff 自相矛盾
  let lines = existsSync(REPORT_FILE) ? readFileSync(REPORT_FILE, 'utf8').split('\n').filter(Boolean) : []
  const mem = lastMemoryReport.get(report.cluster)
  if (mem) {
    let diskTs = ''
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const p = JSON.parse(lines[i] ?? '')
        if (p?.cluster === report.cluster) {
          diskTs = p.generatedAt ?? ''
          break
        }
      } catch { /* 半行跳过 */ }
    }
    if (String(mem.generatedAt ?? '') > String(diskTs)) lines = [...lines, JSON.stringify(mem)]
  }
  /** @type {Set<string>} */
  let prevKeys = new Set()
  let hasPrev = false
  /** @type {string|null} */
  let prevGeneratedAt = null
  // F20-P2:提到循环外供 added 侧共用——上一份的降级段基线残缺(entries 必空),
  // 其键不得参与「新增」判定的对象是残缺基线本身;F21-P2:抑制只该有一轮——
  // 深基线回看最近一份该段未降级的报告,窗口期真新增延迟一轮照常叫人,
  // 否则 diff.added(叫修唯一判据)对窗口期新异常永久静默。
  /** @type {Set<string>} */
  let prevDeg = new Set()
  let prevIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const prev = JSON.parse(lines[i] ?? '')
      if (prev.cluster !== report.cluster) continue
      // 命中同集群上一份才算 hasPrev（他集群/坏行不算——否则首次巡检谎称「与上次对比」）
      hasPrev = true
      prevIdx = i
      prevGeneratedAt = prev.generatedAt ?? null
      // F18-P2:上一份的降级段不参与 resolved（读不到≠恢复了）
      prevDeg = new Set(prev.degradedSections ?? [])
      prevKeys = new Set((prev.findings ?? []).filter((/** @type {any} */ f) => !prevDeg.has(f.id)).flatMap((/** @type {any} */ f) => f.entries.map((/** @type {any} */ e) => findingKey(f, e))))
      break
    } catch { /* 半行跳过 */ }
  }
  // F21-P2:prevDeg 各段回看深基线（最近一份该段未降级的旧报告键集）。
  // 按段不按维:unready-workloads 由 3 维共享,单维 429 也整段标降级,健康维
  // 真新增照样被段级排除——深基线让它在恢复轮补叫。
  /** @type {Map<string, Set<string>>} */
  const deepBase = new Map()
  if (prevIdx > 0) {
    for (let i = prevIdx - 1; i >= 0 && deepBase.size < prevDeg.size; i--) {
      try {
        const older = JSON.parse(lines[i] ?? '')
        if (older.cluster !== report.cluster) continue
        const oldDeg = new Set(older.degradedSections ?? [])
        for (const f of older.findings ?? []) {
          if (prevDeg.has(f.id) && !oldDeg.has(f.id) && !deepBase.has(f.id)) {
            deepBase.set(f.id, new Set((f.entries ?? []).map((/** @type {any} */ e) => findingKey(f, e))))
          }
        }
      } catch { /* 半行跳过 */ }
    }
  }
  const nowDeg = new Set(report.degradedSections ?? [])
  const nowKeys = new Set(report.findings.filter((/** @type {any} */ f) => !nowDeg.has(f.id)).flatMap((/** @type {any} */ f) => f.entries.map((/** @type {any} */ e) => findingKey(f, e))))
  // F19-P2:真降级段 entries 必空,nowKeys 侧过滤对它是 no-op——「本轮读不到的段」
  // 必须直接挡在 resolved 外:上轮存量不许因本轮 429 判「恢复」,否则恢复轮再计
  // added 触发 webhook,同键每轮假叫人（假恢复→假叫修链路）
  const inNowDeg = (/** @type {string} */ k) => [...nowDeg].some((/** @type {string} */ d) => k.startsWith(`${d}/`))
  const segOf = (/** @type {string} */ k) => k.slice(0, k.indexOf('/'))
  // prevGeneratedAt：「疑似关联变更」归因下界——只有两次巡检之间的写才可能是恢复原因
  return {
    hasPrev,
    prevGeneratedAt,
    added: [...nowKeys].filter((k) => {
      if (prevKeys.has(k)) return false
      // 上一份该段降级:基线残缺不能直接判新增——深基线里有→存量(假新增,
      // d9cb9a5 封的就是这条);深基线里没有→窗口期真新增,恢复轮延迟补叫;
      // 无深基线(窗口内全降级)→维持抑制
      if (prevDeg.has(segOf(k))) {
        const base = deepBase.get(segOf(k))
        return base ? !base.has(k) : false
      }
      return true
    }),
    resolved: [...prevKeys].filter((k) => !nowKeys.has(k) && !inNowDeg(k)),
  }
}

/**
 * 跑巡检 + 持久化 + 与上次 diff。
 * @param {string} cluster @param {AbortSignal} [signal]
 */
export async function inspectCluster(cluster, signal) {
  const report = await buildClusterReport(cluster, signal)
  // 残缺报告不许落盘/diff（F2-P2）：attempt() 把 AbortError 也只记进 notes——90s 超时或
  // 发起方 abort 后各维度退化全空，空报告以「最新一份」落盘会把存量异常说成「已恢复」，
  // 下轮成功扫描再把全部存量计为 added 向值班 webhook 假告警。全维失败同理（集群不可达
  // ≠ 集群干净）。抛错让 /inspect 走 502，存量报告保持上一份。
  if (signal?.aborted || report.dimsFailed >= 10) {
    throw new Error(signal?.aborted ? '巡检被中止（超时或发起方断连），残缺报告不落盘' : '巡检所有维度读取失败，集群不可达而非无异常')
  }
  const diff = diffWithLast(report)
  // diff 随报告落盘：inspect_report 透传给 AI、首页读最新份即可显示「上次巡检 +N」
  const persisted = /** @type {any} */ (report)
  persisted.diff = { hasPrev: diff.hasPrev, added: diff.added, resolved: diff.resolved, prevGeneratedAt: diff.prevGeneratedAt }
  // 容量水位随报告落进日摘要：requests 承诺口径不依赖 metrics-server，「还能塞多少」的历史从此可查
  try {
    persisted.water = await clusterCapacity(cluster, signal)
  } catch { /* 容量缺位不拦异常巡检 */ }
  recordDaily(report, diff)
  try {
    const lines = existsSync(REPORT_FILE) ? readFileSync(REPORT_FILE, 'utf8').split('\n').filter(Boolean) : []
    lines.push(JSON.stringify(report))
    // 配额按集群算：共享全局 20 份时，常巡 A 集群会把 B 的历史挤光（diff 静默失忆）
    const perCluster = new Map()
    for (const ln of lines) {
      try {
        const c = JSON.parse(ln)?.cluster ?? '?'
        if (!perCluster.has(c)) perCluster.set(c, [])
        perCluster.get(c).push(ln)
      } catch { /* 半行丢弃 */ }
    }
    const kept = [...perCluster.values()].map((v) => v.slice(-REPORT_CAP)).flat()
    // F41-3:整档重写必须原子——裸 'w' 截断窗口撞上崩溃/ENOSPC 会毁掉全部集群
    // 全部报告历史，重启后 diff 无基线把存量异常全计 added 触发 webhook 假叫修
    writeAtomic(REPORT_FILE, kept.join('\n') + '\n')
    lastMemoryReport.set(report.cluster, report)
    delete persisted.persistError
  } catch (e) {
    // F35-P3:只读挂载不再静默——persistError 随报告透传(面板/AI 可见)、内存基线
    // 顶上防 added 每轮重放叫修、console.error 给容器日志留证
    persisted.persistError = e instanceof Error ? e.message : String(e)
    lastMemoryReport.set(report.cluster, report)
    console.error(`[inspect] ${report.cluster} 报告落盘失败(/reports 将停在旧轮,diff 基线转入内存):`, persisted.persistError)
  }
  return { report, diff }
}

/**
 * 历史报告（新→旧）：巡检页「历史」下拉数据源。整份返回（REPORT_CAP=20 封顶、
 * 各段 entries 已截断），schema 与本次报告一致，前端选中原样渲染。
 * @param {string} cluster
 */
/** @param {string} [cluster] 省略=全部集群 */
export function listReports(cluster) {
  if (!existsSync(REPORT_FILE)) return []
  const out = []
  const lines = readFileSync(REPORT_FILE, 'utf8').split('\n').filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i] ?? '')
      if (cluster && r?.cluster !== cluster) continue
      out.push(r)
    } catch { /* 半行跳过 */ }
  }
  return out
}

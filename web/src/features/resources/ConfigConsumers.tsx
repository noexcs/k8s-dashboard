// 消费者索引（存储配置审计 P0#1/#18）：CM/Secret 没有指回使用方的字段，引用藏在 Pod spec 里
// （env valueFrom / envFrom / volumes 的 configMap|secret|projected），SA 在
// spec.serviceAccountName——对同 ns 的 Pod 列表做一次反向扫描即得「谁在用它」。
// 数据源用 useWatch（与 Pod 列表页同一原语、同 ns 级 list+watch）：Pod 增删帧直接进卡，
// Pod 消失后卡自动归零，不用轮询；跨挂载缓存种子让「列表页 → 详情」零骨架闪。
import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { useWatch } from '@/hooks/useWatch'
import type { K8sObject } from '@/api/types'
import { tf, useT } from '@/i18n'
import { RESOURCE_MAP, detailRoute, kindIconFor } from '@/resources/registry'
import { useCrds } from '@/resources/crds'
import { SectionTitle } from '@/components/SectionTitle'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'

/** 建消费者索引的 kind（CM/Secret/SA 共用同一份 Pod 扫描，SA 只多一个字段比对） */
export const CONFIG_CONSUMER_KINDS: Record<string, true> = {
  ConfigMap: true,
  Secret: true,
  ServiceAccount: true,
}

/** 引用方式徽章：env / envFrom / 卷（volume）。SA 消费者无方式概念（methods 为空） */
type ConsumeMethod = 'env' | 'envFrom' | 'volume' | 'imagePull'
const METHOD_ORDER: ConsumeMethod[] = ['env', 'envFrom', 'imagePull', 'volume']

/** env/envFrom 是 k8s 字段名不翻译；volume 走 res 字典 */
export const methodLabel = (m: ConsumeMethod, t: (key: string) => string) =>
  m === 'volume' ? t('res:methodVolume') : m

export interface ConfigConsumer {
  kind: string
  name: string
  ns: string
  methods: ConsumeMethod[]
}

export interface ConfigConsumersState {
  /** 引用方工作负载（按 Pod 的 controller owner 聚合；Pod 直链、其余 kind 经 registry 路由）。
      裸 Pod（无 owner）也是一行 kind=Pod，计数口径 = 本数组长度 */
  workloads: ConfigConsumer[]
  /** 逐个引用的 Pod（含工作负载名下的；裸 Pod 已在 workloads 里，不重复出现） */
  pods: ConfigConsumer[]
  /** Pod 清单（及其 RS→Deployment 解析）首次同步未完成：骨架位，不得先显「无引用」 */
  loading: boolean
  /** list/watch 失败（含 403）：报错条，绝不塌成「无工作负载引用」假空态 */
  error: string | null
}

// ---- Pod spec 扫描（只声明用到的字段面，形状按 API 原样） ----

interface ConsumerContainer {
  env?: { valueFrom?: { configMapKeyRef?: { name?: string }; secretKeyRef?: { name?: string } } }[]
  envFrom?: { configMapRef?: { name?: string }; secretRef?: { name?: string } }[]
}

interface ConsumerPod extends K8sObject {
  spec?: {
    serviceAccountName?: string
    containers?: ConsumerContainer[]
    initContainers?: ConsumerContainer[]
    ephemeralContainers?: ConsumerContainer[]
    // F25-P3:imagePullSecrets 曾不扫——regcred 显示「0 个工作负载引用」,删除确认
    // 据假空放行,删后同 ns 新调度 Pod ImagePullBackOff;csi 盘 nodePublishSecretRef 同漏
    imagePullSecrets?: { name?: string }[]
    volumes?: {
      configMap?: { name?: string }
      secret?: { secretName?: string }
      csi?: { nodePublishSecretRef?: { name?: string } }
      projected?: { sources?: { configMap?: { name?: string }; secret?: { secretName?: string } }[] }
    }[]
  }
}

interface OwnerRefLite {
  kind: string
  name: string
  controller?: boolean
}

const ownerOf = (obj: K8sObject): OwnerRefLite | null => {
  const refs = (obj.metadata.ownerReferences ?? []) as OwnerRefLite[]
  return refs.find(o => o.controller) ?? refs[0] ?? null
}

/** 单 Pod 判定：命中目标对象名则返回引用方式集合（SA kind 只比对 serviceAccountName） */
function scanPod(pod: ConsumerPod, kind: string, name: string): ConsumeMethod[] | undefined {
  const spec = pod.spec
  if (!spec) return undefined
  if (kind === 'ServiceAccount') {
    // 未写 serviceAccountName 的 Pod 实际跑在 default 上（API 默认值兜底）
    const used = spec.serviceAccountName ?? 'default'
    return used === name ? [] : undefined
  }
  const m = new Set<ConsumeMethod>()
  // F37-P3:ephemeralContainers(kubectl debug/本仓 DebugDialog 建的临时容器)同含
  // env/envFrom——只扫 containers+initContainers 会假 0 引用,删除确认按 0 放行不加
  // caution——:65 F25-P3 注释立的不变量(「引用藏在 Pod spec 里」全量)本就该含它
  for (const c of [...(spec.containers ?? []), ...(spec.initContainers ?? []), ...(spec.ephemeralContainers ?? [])]) {
    for (const e of c.env ?? []) {
      const ref = kind === 'ConfigMap' ? e.valueFrom?.configMapKeyRef : e.valueFrom?.secretKeyRef
      if (ref?.name === name) m.add('env')
    }
    for (const f of c.envFrom ?? []) {
      const ref = kind === 'ConfigMap' ? f.configMapRef : f.secretRef
      if (ref?.name === name) m.add('envFrom')
    }
  }
  for (const v of spec.volumes ?? []) {
    if (kind === 'ConfigMap') {
      if (v.configMap?.name === name) m.add('volume')
      if (v.projected?.sources?.some(s => s.configMap?.name === name)) m.add('volume')
    } else {
      if (v.secret?.secretName === name) m.add('volume')
      if (v.csi?.nodePublishSecretRef?.name === name) m.add('volume')
      if (v.projected?.sources?.some(s => s.secret?.secretName === name)) m.add('volume')
    }
  }
  if (kind === 'Secret' && (spec.imagePullSecrets ?? []).some(s => s.name === name)) m.add('imagePull')
  return m.size > 0 ? METHOD_ORDER.filter(x => m.has(x)) : undefined
}

/** Pod→ReplicaSet→Deployment 链的第二跳：RS 名 → 其 controller Deployment */
function rsOwnerMap(rsItems: K8sObject[]): Map<string, { kind: string; name: string }> {
  const out = new Map<string, { kind: string; name: string }>()
  for (const rs of rsItems) {
    const owner = ownerOf(rs)
    if (owner?.kind === 'Deployment') out.set(rs.metadata.name, { kind: 'Deployment', name: owner.name })
  }
  return out
}

/** Pod 行截断上限（同 RelatedTab selector pods 口径） */
const MAX_POD_ROWS = 50

/**
 * CM/Secret/SA 详情的「谁在用它」：同 ns LIST pods 一次（+ 出现 RS owner 时再 LIST
 * replicasets 一次），扫 env/envFrom/volumes/serviceAccountName。
 * 非目标 kind / cluster ns 不发任何请求（返回空态且 loading=false、error=null）。
 */
export function useConfigConsumers(cluster: string, ns: string, kind: string, name: string): ConfigConsumersState {
  const tracked = CONFIG_CONSUMER_KINDS[kind] === true && ns !== 'cluster' && !!name
  const podWatch = useWatch<ConsumerPod>({
    cluster,
    path: `/api/v1/namespaces/${encodeURIComponent(ns)}/pods`,
    enabled: tracked,
  })
  const hits = useMemo(
    () => (tracked ? podWatch.items.flatMap(p => {
      const methods = scanPod(p, kind, name)
      return methods ? [{ pod: p, methods }] : []
    }) : []),
    [tracked, podWatch.items, kind, name],
  )
  // ReplicaSet 只是中转站：owner 是 RS 的 Pod 真正属于某个 Deployment，展示到 Deployment 层
  const needRs = hits.some(h => ownerOf(h.pod)?.kind === 'ReplicaSet')
  const rsWatch = useWatch<K8sObject>({
    cluster,
    path: `/apis/apps/v1/namespaces/${encodeURIComponent(ns)}/replicasets`,
    enabled: tracked && needRs,
  })
  // F42-P3:Secret 面 SA 一跳——Pod 不写 imagePullSecrets 而是挂 SA 时,regcred 卡片
  // 显示「无工作负载引用」(同 F25-P3 假空族):删除确认据假空放行,删后该 SA 驱动的
  // 全部新调度 ImagePullBackOff。只扫 spec SA 的 pull secrets,SA 自身 env 引用
  // (kind==='ServiceAccount' 目标)不适用本卡 kind 域
  const saWatch = useWatch<K8sObject>({
    cluster,
    path: `/api/v1/namespaces/${encodeURIComponent(ns)}/serviceaccounts`,
    // 仅 Secret 卡扫(其它消费 kind 与 imagePullSecrets 无关);watch 常挂保证
    // loading/error 判定诚实——条件化会产生「未观察」第三态,卡无从区分「无 SA」与「没看」
    enabled: tracked && kind === 'Secret',
  })

  const { workloads, pods } = useMemo(() => {
    const rsOwner = rsOwnerMap(rsWatch.items)
    const wl = new Map<string, ConfigConsumer>()
    const push = (key: string, base: ConfigConsumer, methods: ConsumeMethod[]) => {
      const cur = wl.get(key)
      if (cur) {
        cur.methods = METHOD_ORDER.filter(x => cur.methods.includes(x) || methods.includes(x))
      } else {
        wl.set(key, { ...base, methods: [...methods] })
      }
    }
    const podRows: ConfigConsumer[] = []
    for (const h of hits) {
      let owner = ownerOf(h.pod)
      if (owner?.kind === 'ReplicaSet') owner = rsOwner.get(owner.name) ?? owner
      const podName = h.pod.metadata.name
      const podNs = h.pod.metadata.namespace ?? ns
      if (owner) {
        push(`${owner.kind}/${owner.name}`, { kind: owner.kind, name: owner.name, ns: podNs, methods: [] }, h.methods)
        // 裸 Pod 本身就是 workloads 里的一行，不再重复成第二个 Pod 行
        podRows.push({ kind: 'Pod', name: podName, ns: podNs, methods: [...h.methods] })
      } else {
        push(`Pod/${podName}`, { kind: 'Pod', name: podName, ns: podNs, methods: [] }, h.methods)
      }
    }
    if (kind === 'Secret' && saWatch.lastSync !== null) {
      const saHits = (saWatch.items as K8sObject[]).filter(
        sa => (((sa as unknown as { imagePullSecrets?: { name?: string }[] }).imagePullSecrets) ?? []).some(s => s.name === name),
      )
      // 逐个 SA 成行;不发明聚合行——RESOURCE_MAP 无 'Kind' 条目,detailRoute 会挂,
      // 「引用方」列表只列真实对象(消费方删除确认看的是逐行证据)
      for (const sa of saHits) push(`ServiceAccount/${sa.metadata.name}`, { kind: 'ServiceAccount', name: sa.metadata.name, ns, methods: [] }, ['imagePull'])
    }
    const sorted = [...wl.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
    return { workloads: sorted, pods: podRows }
  }, [hits, rsWatch.items, saWatch.items, kind, name, ns])

  // 首帧判定用 lastSync（watch 语义：null=全量 list 未落定）；RS 链在途也计入，
  // 免得卡片先闪 ReplicaSet 行再换成 Deployment 行
  const neverSynced = podWatch.lastSync === null
  const loading =
    tracked &&
    podWatch.error == null &&
    (neverSynced ||
      (needRs && rsWatch.lastSync === null && rsWatch.error == null) ||
      // F42-P3:SA 链在途同 RS 口径计入——否则卡片先闪「无工作负载引用」再长 SA 行,
      // 一闪而过的假空正落在删除确认的读取窗口里
      (kind === 'Secret' && saWatch.lastSync === null && saWatch.error == null))
  // F39-P2:error 不得只在首帧未同步时暴露——同步后 watch 断流(403 永久停/代理长断)
  // error 常挂而旧门归 null,陈旧快照冒充「确证 0 引用」喂进删除确认框。
  // 错误门只看 tracked:失败即如实外带,卡片落报错条,引用数三态通道转「失败沉默」
  // (ResourceDetailPage:808「绝不猜 0」门自动生效),与 RepoChartsTab 失败可-export 同口径
  // F42Web 复核 P3:SA 维同纪律——读不到 SA ≠ 没有 SA 引用,insight epReadFailed 同闸
  const error = tracked ? podWatch.error ?? saWatch.error : null
  return { workloads, pods, loading, error }
}

/** 消费者行：图标 + kind + 名称 + 方式徽章（与 RelatedTab 的关联行同一形态） */
function ConsumerRow({
  cluster,
  consumer,
  defMap,
}: {
  cluster: string
  consumer: ConfigConsumer
  defMap: Record<string, (typeof RESOURCE_MAP)[string]>
}) {
  const t = useT()
  const Icon = kindIconFor(consumer.kind)
  const def = defMap[consumer.kind]
  const to = def ? detailRoute(def, cluster, def.scope === 'cluster' ? 'cluster' : consumer.ns, consumer.name) : null
  const cls = 'flex w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-[13px] transition-colors hover:bg-accent/50'
  const inner = (
    <>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium">{consumer.kind}</span>
      <span className="min-w-0 flex-1 truncate font-mono" title={consumer.name}>{consumer.name}</span>
      {consumer.methods.map(m => (
        <Badge key={m} variant="outline" className="shrink-0 font-mono text-[11px]">
          {methodLabel(m, t)}
        </Badge>
      ))}
      {to && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
    </>
  )
  if (!to) return <div className={cls}>{inner}</div>
  return <Link to={to} className={cls}>{inner}</Link>
}

/**
 * 「引用工作负载」卡：0 引用显示诚实的「无工作负载引用」；数据未到=骨架；失败=报错条。
 * 概览卡（状态卡后、规格区前）即本组件；关联 tab 用同一 hook 返回值的 refs 通道。
 */
export function ConfigConsumersCard({
  cluster,
  consumers,
}: {
  cluster: string
  consumers: ConfigConsumersState
}) {
  const t = useT()
  const { defs: crds } = useCrds(cluster)
  const defMap = useMemo(
    () => ({ ...Object.fromEntries(crds.map(d => [d.kind, d])), ...RESOURCE_MAP }),
    [crds],
  )
  const { workloads, pods, loading, error } = consumers
  const podTotal = pods.length
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('res:consumersTitle')}</SectionTitle>
        {error != null ? (
          // 取不到≠没有：报错条，绝不降级成「无工作负载引用」
          <Alert variant="destructive">
            <AlertDescription>{tf('res:loadFailed', { msg: error })}</AlertDescription>
          </Alert>
        ) : loading ? (
          <div className="space-y-1.5" aria-busy="true">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-4/5" />
          </div>
        ) : workloads.length === 0 && podTotal === 0 ? (
          <div className="text-[13px] text-muted-foreground">{t('res:consumersNone')}</div>
        ) : (
          <>
            <div className="mb-2 text-[13px] text-muted-foreground">
              {tf('res:consumersCount', { n: workloads.length })}
              {podTotal > 0 && <> · {tf('res:consumersPods', { n: podTotal })}</>}
            </div>
            <div className="space-y-1">
              {workloads.map(w => (
                <ConsumerRow key={`${w.kind}/${w.name}`} cluster={cluster} consumer={w} defMap={defMap} />
              ))}
              {pods.slice(0, MAX_POD_ROWS).map(p => (
                <ConsumerRow key={`Pod/${p.ns}/${p.name}`} cluster={cluster} consumer={p} defMap={defMap} />
              ))}
              {pods.length > MAX_POD_ROWS && (
                <div className="text-xs text-muted-foreground">{tf('res:consumersMorePods', { n: pods.length - MAX_POD_ROWS })}</div>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

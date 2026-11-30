// Related Resources（参考 CLI）：资源详情「关联」tab。
// 上行：ownerReferences 链（逐级 GET 父对象，同命名空间；深度 ≤5 防御环路）。
// 下行：spec.selector.matchLabels → Pod 列表（与 kubectl 的 Deployment→Pods / Service→Pods 等价）。
// 纯既有代理 API + 注册表路由，无需后端改动。
import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { SectionTitle } from '@/components/SectionTitle'
import { ApiError, get, list } from '@/api/client'
import type { K8sObject, Pod } from '@/api/types'
import { tf, useT } from '@/i18n'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { RESOURCE_MAP, apiBase, detailRoute, kindIconFor, type AnyResourceDef } from '@/resources/registry'
import { useCrds } from '@/resources/crds'

/** API 原始 ownerRef 带 apiVersion（types.ts 的窄类型没声明，这里按原始响应形状定义） */
interface OwnerRef {
  apiVersion?: string
  kind: string
  name: string
}

interface ChainItem {
  kind: string
  name: string
  ns: string
  def: AnyResourceDef | null
}

/** ownerReferences 链（含直接父）：child → parent → …；父取不到（跨 ns/RBAC/未知 kind）即停 */
export function useOwnerChain(cluster: string, ns: string, owners: OwnerRef[] | undefined, defMap: Record<string, AnyResourceDef>) {
  const first = owners?.[0]
  // F27-P3:CRD 发现未落定时 defMap 里没有 CRD kind,build 在首个 owner 就 `if (!def)
  // break`——GET 都没发就 resolve [],且被当成功缓存(staleTime 内)+全仓无失效点,
  // CRD 属主对象首开关联 tab 渲染「无关联资源」假空态。用发现的 isFetched 门住:
  // 落定后 enabled 翻转自动发链。残余:discovery partial(某组读不到)时该组 kind 的
  // 属主仍解析不出——侧栏 partial 标注已如实说明,不再叠谎
  const { isFetched: crdsFetched } = useCrds(cluster)
  return useQuery({
    queryKey: ['owner-chain', cluster, ns, owners?.[0] ? `${owners[0].kind}/${owners[0].name}` : ''],
    enabled: !!first && !!cluster && ns !== 'cluster' && crdsFetched,
    staleTime: 30_000,
    retry: 1,
    queryFn: async (): Promise<ChainItem[]> => {
      const build = async (): Promise<ChainItem[]> => {
        const out: ChainItem[] = []
        let cur: OwnerRef | undefined = first
        while (cur && out.length < 5) {
          const def = defMap[cur.kind] ?? null
          if (def) out.push({ kind: cur.kind, name: cur.name, ns, def })
          if (!def) break
          const base = apiBase(def)
          const p =
            def.scope === 'cluster'
              ? `/${base}/${def.version}/${def.resource}/${encodeURIComponent(cur.name)}`
              : `/${base}/${def.version}/namespaces/${encodeURIComponent(ns)}/${def.resource}/${encodeURIComponent(cur.name)}`
          try {
            const parent = await get<K8sObject>(cluster, p)
            const raw = parent.metadata.ownerReferences as OwnerRef[] | undefined
            cur = raw?.[0]
          } catch {
            cur = undefined
          }
        }
        return out
      }
      // 链是逐级串行 GET：慢集群/挂起的代理请求会让骨架无限转。8s 未落定即放弃
      // 本轮（reject→retry:1→再不行落到 owners 兑底行：可导航，只是少向上几级）
      const timeout = Promise.withResolvers<ChainItem[]>()
      const timer = setTimeout(() => timeout.reject(new Error('owner chain timeout (8s)')), 8_000)
      try {
        return await Promise.race([build(), timeout.promise])
      } finally {
        clearTimeout(timer)
      }
    },
  })
}

/** selector→Pods：matchLabels 拼 labelSelector（无 selector 不发请求） */
export function useSelectorPods(cluster: string, ns: string, matchLabels: Record<string, string> | undefined) {
  const labelSelector = useMemo(
    () => Object.entries(matchLabels ?? {}).map(([k, v]) => `${k}=${v}`).join(','),
    [matchLabels],
  )
  const { data, isPending, isError, error } = useQuery({
    queryKey: ['related-pods', cluster, ns, labelSelector],
    enabled: !!labelSelector && !!cluster && ns !== 'cluster',
    staleTime: 15_000,
    // 走 api/client 的 list（同 RevisionsTab）：统一错误形状（ApiError）+ managedFields 剥离，URL 与原裸 fetch 一致
    queryFn: async () => (await list<Pod>(cluster, `/api/v1/namespaces/${encodeURIComponent(ns)}/pods`, { labelSelector })).items,
  })
  return { pods: data ?? [], labelSelector, loading: !!labelSelector && isPending, isError, error }
}

// ---- RBAC 反向绑定（「被绑定引用」边，Role/ClusterRole 详情，RBAC 报告 Top3#2）----
// Role/CR 对象里没有指回绑定的字段，事实在 RB/CRB 的 roleRef 上——反向 LIST join：
// Role ← 同 ns RB（roleRef.kind=Role）；ClusterRole ← CRB + 全 ns RB（RB 引 ClusterRole
// 是真实的 ns 级授权，只查 CRB 会对「仅被 RB 引用的 CR」说谎，行 note 标其 ns）。
// 任一侧 LIST 失败 = 视图不全，报错条，绝不塌成「未被任何绑定引用」假空态。
const RBAC_API = '/apis/rbac.authorization.k8s.io/v1'

/** RB/CRB 列表行只取反查用到的字段面（API 原样，同 ConfigConsumers 就地声明口径） */
interface BindingListRow extends K8sObject {
  roleRef?: { kind?: string; name?: string }
}

const MAX_BIND_ROWS = 50

function useRoleBindingRefs(cluster: string, kind: string | undefined, ns: string, name: string | undefined) {
  const active = (kind === 'Role' || kind === 'ClusterRole') && !!name && !!cluster
  const rbEnabled = active && (kind === 'ClusterRole' || ns !== 'cluster')
  const crbEnabled = active && kind === 'ClusterRole'
  const crbQ = useQuery({
    queryKey: ['rbac-binding-refs-crb', cluster],
    enabled: crbEnabled,
    staleTime: 15_000,
    retry: 0,
    queryFn: async () => (await list<BindingListRow>(cluster, `${RBAC_API}/clusterrolebindings`)).items,
  })
  const rbQ = useQuery({
    queryKey: ['rbac-binding-refs-rb', cluster, kind === 'ClusterRole' ? '*' : ns],
    enabled: rbEnabled,
    staleTime: 15_000,
    retry: 0,
    queryFn: async () =>
      (
        await list<BindingListRow>(
          cluster,
          kind === 'ClusterRole' ? `${RBAC_API}/rolebindings` : `${RBAC_API}/namespaces/${encodeURIComponent(ns)}/rolebindings`,
        )
      ).items,
  })
  const bindings = useMemo(() => {
    if (!active) return []
    const wantRoleKind = kind === 'ClusterRole' ? 'ClusterRole' : 'Role'
    const out: { kind: string; name: string; ns: string; note?: string }[] = []
    for (const b of crbQ.data ?? []) {
      if (b.roleRef?.kind === 'ClusterRole' && b.roleRef.name === name)
        out.push({ kind: 'ClusterRoleBinding', name: b.metadata.name, ns: 'cluster' })
    }
    for (const b of rbQ.data ?? []) {
      if (b.roleRef?.kind !== wantRoleKind || b.roleRef.name !== name) continue
      const bns = b.metadata.namespace ?? ''
      out.push({ kind: 'RoleBinding', name: b.metadata.name, ns: bns, note: kind === 'ClusterRole' ? bns : undefined })
    }
    return out.sort(
      (a, x) => a.kind.localeCompare(x.kind) || a.ns.localeCompare(x.ns) || a.name.localeCompare(x.name),
    )
  }, [active, kind, name, crbQ.data, rbQ.data])
  const pending = (crbEnabled && crbQ.isPending) || (rbEnabled && rbQ.isPending)
  const err = crbQ.error ?? rbQ.error
  return {
    active,
    bindings,
    pending,
    error: active && err != null ? (err instanceof Error ? err.message : String(err)) : null,
  }
}

function RelRow({ cluster, kind, name, ns, defMap, note }: { cluster: string; kind: string; name: string; ns: string; defMap: Record<string, AnyResourceDef>; note?: string }) {
  const Icon = kindIconFor(kind)
  const def = defMap[kind]
  const to = def ? detailRoute(def, cluster, def.scope === 'cluster' ? 'cluster' : ns, name) : null
  // 有路由必须是 <a>(Cmd/中键/新标签可用);无路由(未知 kind)才是 disabled button
  const cls = 'flex w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-[13px] transition-colors hover:bg-accent/50'
  const inner = (
    <>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium">{kind}</span>
      <span className="min-w-0 flex-1 truncate font-mono" title={name}>{name}</span>
      {/* 关联依据说明（如 Endpoints→同名 Service）：引用是怎么成立的，读者不必猜 */}
      {note && <span className="shrink-0 text-xs text-muted-foreground">{note}</span>}
      {to && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
    </>
  )
  if (!to) return <button className={cls} disabled>{inner}</button>
  return <Link to={to} className={cls}>{inner}</Link>
}

/** 通用详情页「关联」tab 内容（owners = metadata.ownerReferences；matchLabels = spec.selector.matchLabels） */
export function RelatedTab({
  cluster,
  ns,
  owners,
  matchLabels,
  workloadKind,
  workloadName,
  refs,
  refsPending,
  refsError,
  refsEmptyNote,
}: {
  cluster: string
  ns: string
  owners: OwnerRef[] | undefined
  matchLabels: Record<string, string> | undefined
  /** 工作负载视角：在 owner/pod 之外补「托管(HPA)/保护(PDB)/入口(Service)」——
      这些资源靠 label/引用关联，此前只能靠 ⌘K 或终端 grep label */
  workloadKind?: string
  workloadName?: string
  /** 纯引用关联（无 ownerRef/selector 的 kind，如 Ingress → 后端 Service）：调用方从 spec 提取，逐条链接 */
  refs?: { kind: string; name: string; note?: string }[]
  /** 引用存在性查询在途（如 Endpoints → 同名 Service 的 GET）：槽位挂骨架，不得先行显示「无关联」 */
  refsPending?: boolean
  /** 引用查询失败（≠404 确证不存在）：诚实报错条，不塌成「无关联资源」假空态 */
  refsError?: string | null
  /** 确证 0 引用时替代通用「无关联资源」的口径文案（消费者 kind：「无工作负载引用」） */
  refsEmptyNote?: string
}) {
  const t = useT()
  const { defs: crds } = useCrds(cluster)
  const defMap = useMemo(() => ({ ...Object.fromEntries(crds.map(d => [d.kind, d])), ...RESOURCE_MAP }), [crds])
  const chainQ = useOwnerChain(cluster, ns, owners, defMap)
  const { pods, labelSelector, loading: podsLoading, isError: podsFailed, error } = useSelectorPods(cluster, ns, matchLabels)
  // Role/ClusterRole 反查绑定（其余 kind 内部 disabled，零请求）；触发 kind 借
  // workloadKind/workloadName——TopologyTab 恒以当前 kind/name 传入
  const roleBinds = useRoleBindingRefs(cluster, workloadKind, ns, workloadName)
  const isWl = workloadKind === 'Deployment' || workloadKind === 'StatefulSet' || workloadKind === 'DaemonSet'
  // enabled 与骨架共用一条闸（useQuery 结果不回传 enabled，F4-P2）
  const ctrlEnabled = isWl && !!workloadName && !!matchLabels && Object.keys(matchLabels ?? {}).length > 0
  const ctrlQ = useQuery({
    queryKey: ['wl-control-plane', cluster, ns, workloadName, workloadKind],
    queryFn: async () => {
      const hpaAt = async (v: string) => list<K8sObject>(cluster, `/apis/autoscaling/${v}/namespaces/${ns}/horizontalpodautoscalers`)
      let hpas: K8sObject[] = []
      try {
        hpas = (await hpaAt('v2')).items
      } catch (e) {
        // F5-P3:v1 回退自身失败(v1 403/代理 5xx)不许把刚容错好的 PDB/Service 一起
        // 拖成整卡蒸发——HPA 维度塌成空,其余两源照列
        if (e instanceof ApiError && e.status === 404) {
          try { hpas = (await hpaAt('v1')).items } catch { /* HPA 不可得,单维度留空 */ }
        }
      }
      // 三源各自容错（F4-P2/P3）：403（受限账号无 pdbs/svcs list 权限）或 policy/v1
      // 未注册曾让整个 queryFn reject——本可列出的 HPA/Service 一起无声蒸发
      const pdbs = (await list<K8sObject>(cluster, `/apis/policy/v1/namespaces/${ns}/poddisruptionbudgets`).catch(() => ({ items: [] as K8sObject[] }))).items
      const svcs = (await list<K8sObject>(cluster, `/api/v1/namespaces/${ns}/services`).catch(() => ({ items: [] as K8sObject[] }))).items
      const sup = (sel: Record<string, string> | undefined) =>
        !!sel && !!matchLabels && Object.entries(matchLabels).every(([k, v]) => sel[k] === v)
      return {
        hpa: hpas.filter(h => {
          const ref = (h as unknown as { spec?: { scaleTargetRef?: { kind?: string; name?: string } } }).spec?.scaleTargetRef
          return ref?.name === workloadName && ref?.kind === workloadKind
        }),
        pdb: pdbs.filter(pp => sup((pp as unknown as { spec?: { selector?: { matchLabels?: Record<string, string> } } }).spec?.selector?.matchLabels)),
        svc: svcs.filter(sv => sup((sv as unknown as { spec?: { selector?: Record<string, string> } }).spec?.selector)),
      }
    },
    enabled: ctrlEnabled,
    staleTime: 15_000,
    retry: 0,
  })

  // 直接父 + 向上链合并去重（query 结果含直接父）
  const chain: ChainItem[] = chainQ.data ?? owners?.map(o => ({ kind: o.kind, name: o.name, ns, def: defMap[o.kind] ?? null })) ?? []

  if (chain.length === 0 && !labelSelector && !refs?.length && !refsPending && !refsError && roleBinds.bindings.length === 0 && !roleBinds.pending && roleBinds.error === null) {
    // 消费者 kind（CM/Secret/SA）给出口径文案：「无工作负载引用」比通用「无关联资源」更准；
    // Role/CR 双侧 LIST 确证 0 绑定同理给「未被任何绑定引用」（cluster-admin 假空态修口）
    return (
      <div className="py-8 text-center text-[13px] text-muted-foreground">
        {roleBinds.active ? t('rbac:noBindingsRef') : refsEmptyNote || t('res:relatedNone')}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {/* 被绑定引用（Role/CR）：RB/CRB roleRef 反查；骨架/报错/行三态，行可点开绑定详情 */}
      {roleBinds.active && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('rbac:boundToTitle')}</SectionTitle>
            {roleBinds.error !== null ? (
              <Alert variant="destructive">
                <AlertDescription>{tf('res:loadFailed', { msg: roleBinds.error })}</AlertDescription>
              </Alert>
            ) : roleBinds.bindings.length === 0 ? (
              roleBinds.pending ? (
                <div className="space-y-1" aria-busy="true">
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-4/5" />
                </div>
              ) : (
                <div className="text-[13px] text-muted-foreground">{t('rbac:noBindingsRef')}</div>
              )
            ) : (
              <div className="space-y-1">
                {roleBinds.bindings.slice(0, MAX_BIND_ROWS).map(b => (
                  <RelRow key={`${b.kind}/${b.ns}/${b.name}`} cluster={cluster} kind={b.kind} name={b.name} ns={b.ns} defMap={defMap} note={b.note} />
                ))}
                {roleBinds.bindings.length > MAX_BIND_ROWS && (
                  <div className="text-xs text-muted-foreground">{tf('rbac:moreBindings', { n: roleBinds.bindings.length - MAX_BIND_ROWS })}</div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}
      {refs && refs.length > 0 && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('res:relatedRefs')}</SectionTitle>
            <div className="space-y-1">
              {refs.map(r => (
                <RelRow key={`${r.kind}/${r.name}`} cluster={cluster} kind={r.kind} name={r.name} ns={ns} defMap={defMap} note={r.note} />
              ))}
            </div>
          </CardContent>
        </Card>
      )}
      {/* 引用存在性在途：骨架占位（数据未到不显「无关联」，同端点卡三态口径） */}
      {refsPending && (
        <div className="space-y-1">
          <Skeleton className="h-9 w-full" />
        </div>
      )}
      {/* 引用查询失败 ≠ 不存在：显式报错条（同 selector-pods 失败口径） */}
      {refsError && (
        <Alert variant="destructive">
          <AlertDescription>{tf('res:loadFailed', { msg: refsError })}</AlertDescription>
        </Alert>
      )}
      {/* owners 不存在时 disabled query 恒 pending，不能据此渲染空卡（refs-only kind 露馅） */}
      {(chain.length > 0 || (chainQ.isPending && !!owners?.length)) && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('res:relatedOwners')}</SectionTitle>
            <div className="space-y-1">
              {chain.map(o => (
                <RelRow key={`${o.kind}/${o.name}`} cluster={cluster} kind={o.kind} name={o.name} ns={o.ns} defMap={defMap} />
              ))}
              {/* 兑底行已在时无骨架位（否则链在途时行+骨架双渲） */}
              {chainQ.isPending && owners?.length && chain.length === 0 && <Skeleton className="h-8 w-full" />}
            </div>
          </CardContent>
        </Card>
      )}
      {/* disabled 的 query isPending 恒真（同文件 chainQ 注释同款陷阱）：
          selector 只写 matchExpressions 时 enabled 永假，骨架必须与 enabled 同闸否则永久转圈（F4-P2） */}
      {ctrlEnabled && ctrlQ.isPending && <Skeleton className="h-24 w-full" />}
      {isWl && ctrlQ.data && (ctrlQ.data.hpa.length > 0 || ctrlQ.data.pdb.length > 0 || ctrlQ.data.svc.length > 0) && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('res:relatedCtlTitle')}</SectionTitle>
            <div className="space-y-1">
              {[
                ...ctrlQ.data.hpa.map(h => ({ kind: 'HorizontalPodAutoscaler', name: h.metadata.name })),
                ...ctrlQ.data.pdb.map(p => ({ kind: 'PodDisruptionBudget', name: p.metadata.name })),
                ...ctrlQ.data.svc.map(sv => ({ kind: 'Service', name: sv.metadata.name })),
              ].map(x => (
                <RelRow key={`${x.kind}/${x.name}`} cluster={cluster} kind={x.kind} name={x.name} ns={ns} defMap={defMap} />
              ))}
            </div>
          </CardContent>
        </Card>
      )}
      {labelSelector && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{tf('res:relatedPods', { sel: labelSelector })}</SectionTitle>
            {podsFailed ? (
              // 错误态显式提示（对齐 RevisionsTab），避免失败被渲染成「未匹配到 Pod」假空态
              <Alert variant="destructive">
                <AlertDescription>{tf('res:loadFailed', { msg: error?.message ?? t('res:unknownError') })}</AlertDescription>
              </Alert>
            ) : podsLoading && pods.length === 0 ? (
              <div className="space-y-1">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-4/5" />
              </div>
            ) : pods.length === 0 ? (
              <div className="text-[13px] text-muted-foreground">{t('res:relatedNoPods')}</div>
            ) : (
              <div className="space-y-1">
                {pods.slice(0, 50).map(p => (
                  <RelRow key={p.metadata.uid} cluster={cluster} kind="Pod" name={p.metadata.name} ns={p.metadata.namespace ?? ns} defMap={defMap} />
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

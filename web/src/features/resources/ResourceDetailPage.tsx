// 通用资源详情页：/c/:cluster/r/:kind/:ns/:name（cluster scope 的 ns 段为 'cluster'）
// 概览（metadata/owner/labels/annotations）+ 事件 + YAML 查看/编辑/Apply（乐观锁）+ 删除。
// 取代原 YamlPage（9 种内置类型白名单）；全部注册表 kind 可用。
import type { ReactNode } from 'react'
import { AlertTriangle, Check, ChevronRight, Copy, Loader2, MessageSquareText, MoreHorizontal, PencilLine, RotateCcw, Trash2, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, NavLink, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { parse } from 'yaml'
import { toast } from 'sonner'
import { ApiError, deleteObject, get, list } from '@/api/client'
import { usePermissions, deniedReason, type PermissionCheck } from '@/hooks/usePermissions'
import { useWatch } from '@/hooks/useWatch'
import { tf, useLang, useT } from '@/i18n'
import { askAi } from '@/features/ai/askBus'
import type { Event, K8sObject } from '@/api/types'
import { cn } from '@/lib/utils'
import { detailRoute, fmtCreated, itemPath, listPath, listRoute, RESOURCE_MAP, type AnyResourceDef } from '@/resources/registry'
import { useCrds } from '@/resources/crds'
import { ActionMenuItem, WorkloadActions, WORKLOAD_KINDS, useAggLogsGate, WorkloadLogsMenuItem } from './WorkloadActions'
import { WorkloadLogsDialog } from './WorkloadLogsDialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { WorkloadDeployActions, ROLLBACKABLE } from './WorkloadDeployActions'
import { eventReasonLabel, eventTypeLabel } from '@/lib/eventL10n'
import { SectionTitle } from '@/components/SectionTitle'
import { SetImageDialog } from './SetImageButton'
import { ExposeDialog } from './ExposeButton'
import { findPrevRevision, REVISION_KINDS, RevisionsTab, useRevisions } from './RevisionsTab'
import { RolloutConfirmDialog } from './PauseRolloutButton'
import { TopologyTab } from './TopologyTab'
import { ConfigMapValues, SecretValues } from './SecretValues'
import { CONFIG_CONSUMER_KINDS, ConfigConsumersCard, methodLabel, useConfigConsumers, type ConfigConsumersState } from './ConfigConsumers'
import { ChangeTraceCard } from './ChangeTraceCard'
import { CronJobActions } from './CronJobActions'
import { JobActions } from './JobActions'
import { PodSpecSection } from './PodSpecSection'

import { PvcExpandButton } from './PvcExpandButton'
import { NetworkPolicyEditor } from './NetworkPolicyEditor'
import { IngressEditor } from './IngressEditor'
import { KeyValueEditor } from './KeyValueEditor'
import { HpaEditor } from './HpaEditor'
import { CreateResourceDialog, stripForClone, useDefMap } from './CreateResourceDialog'
import { fmtTime, parseQty } from '@/lib/format'
import { buildBars } from '@/components/NsQuotaChip'
import { useFlash } from '@/lib/useFlash'
import { conditionBad, toneChip, toneDot, toneText, type Tone } from '@/lib/tone'
import { DetailSkeleton } from './DetailSkeleton'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { GatedButton } from '@/components/GatedButton'
import { PortLinks } from '@/components/PortLinks'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Card, CardContent } from '@/components/ui/card'
import { FileQuestion } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useYamlEdit, YamlDiff, YamlEditor, YamlView } from './YamlTab'

export function ResourceDetailPage() {
  const { cluster, kind, ns, name } = useParams()
  const location = useLocation()
  const t = useT()
  // 深链刷新时 CRD 发现可能未完成：def 优先取 RESOURCE_MAP，其次直接取发现数据
  //（map 写入在 effect 里、晚于 render，不能只依赖 map）；发现未落定给占位。
  const { defs, isFetched, partial } = useCrds(cluster)
  // F31-P3:同列表页——URL 原文 kind 不许命中原型成员绕过 NotFoundState 出口
  const def = kind ? (Object.hasOwn(RESOURCE_MAP, kind) ? RESOURCE_MAP[kind] : undefined) ?? defs.find(d => d.kind === kind) : undefined
  // 发现是两跳 + retry:4（单跳 20s 超时），tailnet 中继深链能挂 30s+。5s 未落定即
  // 放弃「马上就好」的假象：占位从脉冲骨架降级为纯平铺静态块（发现完成时仍增量升级）
  const [discoveryGaveUp, setDiscoveryGaveUp] = useState(false)
  useEffect(() => {
    if (!kind || def || isFetched) return
    const id = setTimeout(() => setDiscoveryGaveUp(true), 5_000)
    return () => clearTimeout(id)
  }, [kind, def, isFetched])
  if (!def || !ns || !name || !cluster) {
    return isFetched ? (
      // #11 死屏补出口：未知 kind 也要能一步回到该集群可落地页（/r/Pod 由列表页重定向到专用 Pods 列表）
      <NotFoundState
        // F21-P3:发现 partial 时不判「不存在该类型」,说「暂时解析不到+稍后重试」
        title={t(partial ? 'res:kindUnresolvedTitle' : 'res:unknownKindTitle')}
        desc={tf(partial ? 'res:kindUnresolvedPartial' : 'res:unknownKindDesc', { kind: kind ?? '-' })}
        to={cluster ? listRoute(RESOURCE_MAP.Pod, cluster) : undefined}
      />
    ) : (
      // 发现等待位：骨架而非纯文案（发现完成后本组件直接渲染实例，无需刷新）
      <div className="p-4">
        <DetailSkeleton pulse={!discoveryGaveUp} />
      </div>
    )
  }
  // 通用 /r/ 路由下专用详情优先：Pod 走增强详情，Node 走节点专用页
  // 旧 /yaml/ 路由保留 YAML 查看（Pod 详情页有入口）
  const fromYamlAlias = location.pathname.includes('/yaml/')
  if (!fromYamlAlias) {
    if (def.dedicated === 'pods' && ns !== 'cluster') {
      return <Navigate to={`/c/${encodeURIComponent(cluster ?? '')}/ns/${encodeURIComponent(ns)}/pods/${encodeURIComponent(name)}`} replace />
    }
    if (def.dedicatedDetail) {
      return <Navigate to={detailRoute(def, cluster, ns, name)} replace />
    }
  }
  return <DetailBody def={def} cluster={cluster} ns={ns} name={name} initialTab={fromYamlAlias ? 'yaml' : 'overview'} />
}

type DetailTab = 'overview' | 'related' | 'revisions' | 'events' | 'yaml'

/** tab 面板（role=tabpanel）：切换时挂载淡入一眼（motion-safe，@starting-style 首帧透明） */
const TAB_CONTENT_CLS =
  'min-h-0 flex-1 overflow-auto opacity-100 transition-opacity duration-120 motion-safe:[@starting-style]:opacity-0'

/** YAML 解析结果：K8s 通用对象 + spec.replicas（扩缩容默认值）+ spec.completions（Job 头图）+ status（头图/状态卡） */
interface YamlDoc extends K8sObject {
  spec?: { replicas?: unknown; completions?: unknown }
  status?: unknown
}

/**
 * NS 详情「内容清点」（T2/P0-4+P1-5）的主要 kind：各发一次 scoped LIST（单页），
 * 独立查询独立渲染——数据到手一个渲染一个，整卡不等齐。概览清点卡与删除确认的
 * 清点行共用同一组缓存键（对话框打开不重复发请求）。
 */
const NS_INVENTORY_KINDS = (
  ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Service', 'ConfigMap', 'Secret'] as const
)
  .map(k => RESOURCE_MAP[k])
  .filter(d => d !== undefined)

interface NsInventoryItem {
  def: AnyResourceDef
  /** null = 未到手（在途或失败，由 pending/failed 区分）；到手即真实计数，含真 0 */
  count: number | null
  pending: boolean
  failed: boolean
}

function DetailBody({
  def,
  cluster,
  ns,
  name,
  initialTab,
}: {
  def: AnyResourceDef
  cluster: string
  ns: string
  name: string
  initialTab: DetailTab
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const path = itemPath(def, ns, name)
  const t = useT()
  // RBAC：编辑 YAML/Apply 需 update；删除需 delete（cluster-scoped 不带 namespace）
  const checks = useMemo<PermissionCheck[]>(() => {
    const namespace = def.scope === 'namespaced' && ns !== 'cluster' ? ns : undefined
    return [
      { verb: 'update', group: def.group, version: def.version, resource: def.resource, namespace },
      { verb: 'delete', group: def.group, version: def.version, resource: def.resource, namespace },
      { verb: 'create', group: def.group, version: def.version, resource: def.resource, namespace },
      // F5-P3:PVC 扩容实写是 PATCH,门随实际动作(见 canPatch)
      { verb: 'patch', group: def.group, version: def.version, resource: def.resource, namespace },
    ]
  }, [def, ns])
  const { can } = usePermissions(cluster, checks)
  const canUpdate = can(checks[0])
  const canDelete = can(checks[1])
  const canCreate = can(checks[2])
  const canPatch = can(checks[3]) // F5-P3：PVC 扩容（PATCH 本体）的门

  const {
    yamlText,
    isLoading,
    error,
    editing,
    draft,
    startEdit,
    discard,
    setDraft,
    applying,
    applyError,
    doApply,
    conflict,
    setConflict,
    reloadYaml,
  } = useYamlEdit({ cluster, path })

  // tab ↔ URL 双向（形态对齐 PodDetailPage：?tab= 派生 + replace 写回，全库统一 replace）：
  // 刷新/分享直达同款 tab。URL 无 tab 参 = initialTab（/yaml/ 别名进来直落 YAML）。
  // revisions/events 是按 kind/作用域条件渲染的 tab，深链指到不存在的 tab 回落默认值。
  const [sp, setSp] = useSearchParams()
  const canEvents = def.scope === 'namespaced' && ns !== 'cluster'
  const canRevisions = canEvents && !!REVISION_KINDS[def.kind]
  // NS 分支不挂「关联」tab（P1-5）：NS 无 owner/selector/引用边，该 tab 只会给
  // 「无关联资源」假空态（分区里 20+ 对象在册）；「里面有什么」的答案 = 概览的
  // 内容清点卡。深链 ?tab=related 对 NS 回落概览。
  const canRelated = def.kind !== 'Namespace'
  const tab: DetailTab = (() => {
    const want = sp.get('tab')
    if (want === 'overview' || want === 'yaml') return want
    if (want === 'related' && canRelated) return want
    if (want === 'events' && canEvents) return want
    if (want === 'revisions' && canRevisions) return want
    return initialTab
  })()
  const setTab = (v: DetailTab) =>
    setSp(s => { s.set('tab', v); return s }, { replace: true })
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [cloneOpen, setCloneOpen] = useState(false)
  // 头栏唯一「更多」：聚合日志/暂停/改镜像/暴露/克隆统一收纳（F10，11 按钮等权墙）
  const canLogs = useAggLogsGate(cluster, ns)
  // 菜单除噪（P1#7）：聚合日志只对「有自己的 Pod 且日志弹窗支持聚合」的 kind 渲染——RBAC 通过≠kind 适用，
  // Secret 名找 Pod 只会点开空弹窗；Job 不在 WORKLOAD_KINDS(无 scale/restart)但 Pod 日志真实存在,
  // 且 Jobs 行菜单同源可用——详情不给即倒退,单独并入;克隆前的分隔线仅在上方确有动作项时出现
  const menuLogs = WORKLOAD_KINDS[def.kind] !== undefined || def.kind === 'Job'
  const menuAboveClone = menuLogs || ROLLBACKABLE[def.kind] !== undefined
  const [logsOpen, setLogsOpen] = useState(false)
  // 「更多」菜单项的对话框宿主（菜单收起会卸载 Content，状态必须在这里）
  const [imageOpen, setImageOpen] = useState(false)
  const [exposeOpen, setExposeOpen] = useState(false)
  // 「暂停滚动/继续滚动」确认框（M1 + medium#5 两向同族）同样宿主持有，单状态复用——
  // 方向由渲染期 deployPaused 决定；「回滚到上一版」跳历史 tab 的待处理信号
  const [rolloutOpen, setRolloutOpen] = useState(false)
  const [rollbackPrevReq, setRollbackPrevReq] = useState(false)
  // F27-P3:「回滚到上一版」信号跨对象残留——置位后 revisionsQ 在途期间切走,
  // RevisionsTab 消费 effect 的 `if (!rollbackPrev || isLoading) return` 不落清零,
  // path 变化页侧又无复位 → B 对象 History tab 自动弹 B 的上一版回滚确认,
  // 用户对 A 的意图被静默转嫁。身份变化渲染期清旗（useYamlEdit 同形态,
  // 渲染期对比不吃 StrictMode 双跑）
  const [rbIdent, setRbIdent] = useState(`${cluster}|${path}`)
  if (rbIdent !== `${cluster}|${path}`) {
    setRbIdent(`${cluster}|${path}`)
    setRollbackPrevReq(false)
  }
  const cloneDefMap = useDefMap(cluster)
  const [deleting, setDeleting] = useState(false)
  const [deleted, setDeleted] = useState(false)

  // 换资源（同组件实例内 path 变化）：YAML 状态复位。tab 无需重置——站内跳详情一律
  // 不带 query，新 URL 无 ?tab= 时派生值即回默认 tab。渲染期对比 prev-path 而非
  // 挂载 effect（StrictMode 双跑 effect 会把首挂载当换资源；useWatch 同款形态）。
  // F9-P2:path/cluster 维复位已内聚进 useYamlEdit（身份含 cluster）,页面不再独持 prevPath

  // F27-P3 守卫对:挂载旗 + 渲染期同步的资源身份。DELETE/prompt 类慢写完成时两者
  // 任一不匹配 = 用户已离开或换看别的对象,异步收尾不得再动本组件状态与路由
  const aliveRef = useRef(true)
  // setup 复位 true:dev 全程 StrictMode 双挂载,cleanup 跑一次后不复位会把守卫
  // 终身钉 false——正常删除只出 toast 永不回列表(InstallChartDialog F1Web P3 同坑)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  const identRef = useRef(`${cluster}|${path}`)
  identRef.current = `${cluster}|${path}`

  const doDelete = useCallback(async () => {
    setDeleting(true)
    const ident = `${cluster}|${path}`
    try {
      await deleteObject(cluster, path, `UI 删除 ${def.kind}`)
      // 失效详情/yaml 缓存（F2Web P3）：不失效则 staleTime 内返回列表再进详情，
      // 缓存直接命中已删对象、零报错（YamlTab 的 Apply 路径有失效，删除路径此前独漏）
      queryClient.invalidateQueries({ queryKey: ['yaml', cluster, path] })
      // F27-P3:慢 DELETE 在途时用户导航离开（或同实例换看 B——站内详情互链），
      // 闭包 resolve 后无条件 setDeleted+navigate 会把用户从正在读的页面瞬移回
      // 被删 kind 列表、deleted 旗还挂到 B 头上。身份已变只落 toast/失效（删除
      // 事实与位置无关），不再动本组件状态与路由（F9-P2 挂载/世代门同纪律）
      if (aliveRef.current && ident === identRef.current) setDeleted(true)
      // NS 删除 200 ≠ 消失：级联回收前对象一直 Terminating，toast 只承诺「已发起」，
      // 终态跟随列表如实收敛（行消失 = 真删完），不说谎
      toast.success(
        def.kind === 'Namespace'
          ? tf('sys:nsDeleteStarted', { name })
          : tf('res:deleted', { kind: def.kind, name }),
      )
      if (aliveRef.current && ident === identRef.current) navigate(listRoute(def, cluster))
    } catch (e) {
      // 此前无 catch：RBAC 竞态、finalizer 409、网络失败全部静默——对话框不关、
      // 零反馈，用户只能反复点击重试。全站写操作都有 toast，这里补齐
      toast.error(tf('res:deleteFailed', { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      setDeleting(false)
    }
  }, [cluster, path, def, name, navigate, queryClient])

  // YAML 解析结果按文本缓存（此前每 render 2-3 次 parse）
  // 注意：本 useMemo 必须位于所有早退分支之前——isLoading 早退若排在它前面，
  // 数据到达后的 render hook 数量会 +1，触发 "Rendered more hooks" 崩溃
  const parsed = useMemo(() => {
    if (!yamlText) return null
    try {
      return parse(yamlText) as YamlDoc
    } catch {
      return null
    }
  }, [yamlText])

  // 「关联」tab 用：selector 两种形状——工作负载 = {matchLabels}；Service = 裸 label map
  // （k8s-app: kube-dns）。统一归一为 label map；非纯字符串 map（如 matchExpressions
  // 结构）返回 undefined 不发请求。
  const relatedMatchLabels = useMemo(() => {
    const sel = (parsed as unknown as { spec?: { selector?: unknown } })?.spec?.selector
    if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return undefined
    const ml = (sel as { matchLabels?: Record<string, string> }).matchLabels
    if (ml) return ml
    const vals = Object.values(sel)
    return vals.length > 0 && vals.every(v => typeof v === 'string') ? (sel as Record<string, string>) : undefined
  }, [parsed])

  // Endpoints「关联」：k8s 语义 Endpoints 与 Service 同名同 ns 成对存在，但对象里
  // 没有指回 Service 的字段——GET 同名 Service 确证存在才链（404=确证没有→诚实空态；
  // 其他失败=未知→报错条，绝不拿「查询失败」当「不存在」）
  const sameSvcQ = useQuery({
    queryKey: ['eps-same-service', cluster, ns, name],
    queryFn: () => get<K8sObject>(cluster, `/api/v1/namespaces/${encodeURIComponent(ns)}/services/${encodeURIComponent(name)}`),
    enabled: def.kind === 'Endpoints' && ns !== 'cluster',
    staleTime: 15_000,
    retry: 0,
  })
  // 404 是确证的「没有」，不是取不到：不报错条，走诚实空态
  const sameSvcMissing = sameSvcQ.error instanceof ApiError && sameSvcQ.error.status === 404

  // 消费者索引（P0#1）：CM/Secret/SA 的「引用工作负载」卡与关联 tab 共用这一次 hook 调用
  //（同数据源），数据来自同 ns Pod watch，Pod 消失后卡与 refs 自动归零。
  const consumers = useConfigConsumers(cluster, ns, def.kind, name)
  const trackedConsumers = CONFIG_CONSUMER_KINDS[def.kind] === true && ns !== 'cluster'
  const { workloads: consumerWorkloads, pods: consumerPods, loading: consumersLoading, error: consumersError } = consumers

  // 「回滚到上一版」菜单项与「历史」tab 共用 useRevisions（同缓存键）：菜单打开前就得
  // 知道有没有上一版可回滚（置灰 + title），点击后 tab 内直接选中上一版
  const revisionsQ = useRevisions(def, cluster, ns, name, canRevisions)

  // 删 PVC 的后果行（P1#4）：回收策略写在绑定的 PV 上，spec.volumeName → 1 次 GET 即得
  const pvcVolumeName =
    def.kind === 'PersistentVolumeClaim' && ns !== 'cluster'
      ? String((parsed?.spec as { volumeName?: unknown } | undefined)?.volumeName ?? '')
      : ''
  const pvQ = useQuery({
    queryKey: ['pv-reclaim', cluster, pvcVolumeName],
    enabled: pvcVolumeName !== '',
    staleTime: 30_000,
    retry: 0,
    queryFn: () =>
      get<K8sObject & { spec?: { persistentVolumeReclaimPolicy?: string } }>(
        cluster,
        `/api/v1/persistentvolumes/${encodeURIComponent(pvcVolumeName)}`,
      ),
  })
  const reclaimPolicy = pvQ.data?.spec?.persistentVolumeReclaimPolicy ?? ''

  // 引用三态（在途/失败/确证为空）统一走 refs/refsPending/refsError 通道。
  // Ingress 补充：后端 Service 无 ownerRef/selector，rules/defaultBackend 里的引用即关联
  const relatedRefs = useMemo(() => {
    if (trackedConsumers) {
      // 在途/失败时数组给空，三态由 refsPending/refsError 表达（Endpoints 同款口径）
      if (consumersLoading || consumersError !== null) return []
      return [...consumerWorkloads, ...consumerPods].map(c => ({
        kind: c.kind,
        name: c.name,
        note: c.methods.length > 0 ? c.methods.map(m => methodLabel(m, t)).join(' · ') : undefined,
      }))
    }
    if (def.kind === 'Endpoints') {
      // 存在（GET 成功）才有 ref；在途/失败时数组为空，三态由 refsPending/refsError 表达
      return sameSvcQ.isSuccess ? [{ kind: 'Service', name, note: t('res:relatedSameService') }] : []
    }
    if (def.kind !== 'Ingress') return undefined
    type IngSpec = {
      rules?: { http?: { paths?: { backend?: { service?: { name?: string } } }[] } }[]
      defaultBackend?: { service?: { name?: string } }
    }
    const spec = (parsed as unknown as { spec?: IngSpec } | null)?.spec
    const names = new Set<string>()
    for (const r of spec?.rules ?? []) for (const p of r.http?.paths ?? []) { const n = p.backend?.service?.name; if (n) names.add(n) }
    const db = spec?.defaultBackend?.service?.name
    if (db) names.add(db)
    return [...names].map(n => ({ kind: 'Service', name: n }))
  }, [parsed, def.kind, sameSvcQ.isSuccess, name, t, trackedConsumers, consumersLoading, consumersError, consumerWorkloads, consumerPods])
  const relatedRefsPending =
    (def.kind === 'Endpoints' && ns !== 'cluster' && sameSvcQ.isPending) || (trackedConsumers && consumersLoading)
  const relatedRefsError = trackedConsumers
    ? consumersError
    : def.kind === 'Endpoints' && sameSvcQ.error != null && !sameSvcMissing
      ? sameSvcQ.error instanceof Error ? sameSvcQ.error.message : String(sameSvcQ.error)
      : null
  // 消费者 kind 确证 0 引用：关联 tab 空态用「无工作负载引用」口径（而非通用「无关联资源」）
  const relatedRefsEmptyNote =
    trackedConsumers && !consumersLoading && consumersError === null ? t('res:consumersNone') : undefined

  // 克隆：剥除服务端字段后的源 YAML（打开对话框预填）
  const cloneYaml = useMemo(() => (parsed ? stripForClone(parsed as unknown as Record<string, unknown>) : undefined), [parsed])

  // NS 详情内容清点（P0-4/P1-5）：kind 数组是模块级常量 → hook 数量恒定；useQueries 把
  // N 个动态查询并为单次调用。NS 详情的 ns 路由段是 'cluster' 占位，真实命名空间 = name。
  const isNsDetail = def.kind === 'Namespace' && ns === 'cluster'
  const invResults = useQueries({
    queries: NS_INVENTORY_KINDS.map(d => ({
      queryKey: ['ns-inv', cluster, name, d.kind],
      queryFn: () => list<K8sObject>(cluster, listPath(d, name)),
      enabled: isNsDetail,
      staleTime: 30_000,
      retry: 0,
    })),
  })
  const nsInventory: NsInventoryItem[] = useMemo(
    () =>
      NS_INVENTORY_KINDS.map((d, i) => ({
        def: d,
        count: invResults[i].isSuccess ? invResults[i].data.items.length : null,
        pending: invResults[i].isPending,
        failed: invResults[i].isError,
      })),
    [invResults],
  )

  if (deleted) return null
  if (isLoading) return <DetailSkeleton />
  if (error) {
    if (error instanceof ApiError && error.status === 404) {
      return (
        <NotFoundState
          title={tf('res:kindNotFound', { kind: def.kind })}
          desc={tf('res:kindNotFoundDesc', { ref: `${ns}/${name}` })}
          to={listRoute(def, cluster)}
        />
      )
    }
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {tf('res:loadFailed', { msg: error.message })}
      </div>
    )
  }
  if (!yamlText) return <DetailSkeleton />

  let currentReplicas: number | undefined
  // yaml 解析失败时不给默认副本数
  if (!editing && typeof parsed?.spec?.replicas === 'number') currentReplicas = parsed.spec.replicas
  // Deployment 未写 spec.paused = 未暂停（false）；显式 boolean 直接用；其他 kind 不适用
  const deployPaused =
    !editing && (typeof (parsed?.spec as { paused?: unknown } | undefined)?.paused === 'boolean'
      ? (parsed!.spec as { paused: boolean }).paused
      : def.kind === 'Deployment'
        ? false
        : undefined)

  return (
    <div className="flex h-full flex-col motion-safe:[@starting-style]:opacity-0 transition-opacity duration-150">
      {/* 窄屏：标题保持最小宽度并独占第一行，操作按钮组换到第二行 */}
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="min-w-[12rem] flex-1 truncate font-mono text-[16px] leading-none font-medium" title={`${def.kind}/${name}`}>
          {def.kind}/{name}
          {def.scope === 'namespaced' && ns !== 'cluster' && (
            <span className="ml-1.5 font-sans text-[13px] text-muted-foreground">({ns})</span>
          )}
        </h1>
        <div className="ml-auto flex items-center gap-2">
          {editing ? (
            <>
              <Button variant="ghost" onClick={discard}>
                <RotateCcw className="size-3.5" />
                {t('res:discard')}
              </Button>
              <GatedButton allowed={canUpdate} reason={deniedReason(checks[0])} variant="default" busy={applying} onClick={() => void doApply()}>
                {applying ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                Apply
              </GatedButton>
            </>
          ) : (
            <>
              <WorkloadActions def={def} cluster={cluster} ns={ns} name={name} currentReplicas={currentReplicas} menuMode />
              {def.kind === 'CronJob' && (
                <CronJobActions
                  cluster={cluster}
                  ns={ns}
                  name={name}
                  suspend={(parsed?.spec as { suspend?: boolean } | undefined)?.suspend ?? false}
                  allowed={canUpdate}
                />
              )}
              {def.kind === 'Job' && parsed && ns !== 'cluster' && (() => {
                const conds = ((parsed.status as { conditions?: { type?: string; status?: string }[] } | undefined)?.conditions ?? [])
                const done = conds.some(c => c.status === 'True' && (c.type === 'Complete' || conditionBad(c.type, c.status)))
                return done ? null : (
                  <JobActions
                    cluster={cluster}
                    ns={ns}
                    name={name}
                    suspend={(parsed.spec as { suspend?: boolean } | undefined)?.suspend ?? false}
                    allowed={canUpdate}
                  />
                )
              })()}
              {def.kind === 'PersistentVolumeClaim' && parsed && ns !== 'cluster' && (
                <PvcExpandButton
                  cluster={cluster}
                  ns={ns}
                  name={name}
                  pvc={parsed as unknown as Record<string, unknown>}
                  allowed={canPatch}
                />
              )}
              {def.kind === 'NetworkPolicy' && parsed && ns !== 'cluster' && (
                <NetworkPolicyEditor
                  cluster={cluster}
                  ns={ns}
                  name={name}
                  obj={parsed as unknown as Record<string, unknown>}
                  allowed={canUpdate}
                  reason={deniedReason(checks[0])}
                />
              )}
              {/* Ingress：host/path 是线上流量入口，结构化表单 + 实时 YAML 预览（裸 YAML 易改错） */}
              {def.kind === 'Ingress' && parsed && ns !== 'cluster' && (
                <IngressEditor
                  cluster={cluster}
                  ns={ns}
                  name={name}
                  obj={parsed as unknown as Record<string, unknown>}
                  allowed={canUpdate}
                  reason={deniedReason(checks[0])}
                />
              )}
              {/* ConfigMap/Secret：键值表格编辑（kind 判定在组件内，非目标 kind 渲染 null） */}
              {(def.kind === 'ConfigMap' || def.kind === 'Secret') && parsed && ns !== 'cluster' && (
                <KeyValueEditor
                  cluster={cluster}
                  ns={ns}
                  name={name}
                  obj={parsed as unknown as Record<string, unknown>}
                  allowed={canUpdate}
                  reason={deniedReason(checks[0])}
                  consumers={consumers}
                />
              )}
              {/* HPA：指标 target/behavior 手写易错，表单化（编辑保留未知键并告警） */}
              {def.kind === 'HorizontalPodAutoscaler' && parsed && ns !== 'cluster' && (
                <HpaEditor
                  cluster={cluster}
                  ns={ns}
                  name={name}
                  obj={parsed as unknown as Record<string, unknown>}
                  allowed={canUpdate}
                  reason={deniedReason(checks[0])}
                />
              )}
              {/* 唯一「更多」下拉。项内动作若需对话框（改镜像/暴露），状态一律挂在
                  本组件（菜单 Content 收起即卸载，对话框状态必须活在菜单外——
                  曾尝试 forceMount 保挂载，Radix modal 的 RemoveScroll 按 present
                  生效会把整页滚轮/点击锁死）。
                  NS 分支整菜单摘除（P1-6）：聚合日志/回滚/改镜像/暴露/克隆对命名空间
                  全无运维语义——克隆 = 同名 YAML 再 Apply 必 409，摘剩空壳不如不留按钮 */}
              {def.kind !== 'Namespace' && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" className="gap-1">
                    <MoreHorizontal className="size-3.5" />
                    {t('res:menuMore')}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-36 text-popover-foreground">
                  {menuLogs && <WorkloadLogsMenuItem allowed={canLogs} onSelect={() => setLogsOpen(true)} />}
                  {menuLogs && <DropdownMenuSeparator />}
                  {def.scope === 'namespaced' && ns !== 'cluster' && (
                    <WorkloadDeployActions def={def} cluster={cluster} ns={ns} name={name} paused={deployPaused} menuMode onImage={() => setImageOpen(true)} onExpose={() => setExposeOpen(true)} onConfirm={() => setRolloutOpen(true)} />
                  )}
                  {/* M2：回滚动作此前只活在「历史」tab 里，页面任何地方无「回滚」字样。
                      置灰口径与 tab 同源（findPrevRevision）；查询失败不置灰——点击进 tab
                      看完整报错（revisionsFailed 条），比在菜单里编一句更诚实 */}
                  {canRevisions && (
                    <ActionMenuItem
                      allowed={canUpdate && (revisionsQ.isError || findPrevRevision(revisionsQ.revisions) !== undefined)}
                      reason={
                        !canUpdate
                          ? deniedReason(checks[0])
                          : revisionsQ.isLoading
                            ? t('res:loading')
                            : t('res:noRollbackYet')
                      }
                      onSelect={() => {
                        setTab('revisions')
                        setRollbackPrevReq(true)
                      }}
                      icon={<Undo2 className="size-3.5" />}
                      label={t('res:rollbackPrev')}
                    />
                  )}
                  {parsed && menuAboveClone && <DropdownMenuSeparator />}
                  {parsed && (
                    <ActionMenuItem allowed={canCreate} reason={deniedReason(checks[2])} onSelect={() => setCloneOpen(true)} icon={<Copy className="size-3.5" />} label={t('res:clone')} />
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              )}
              {imageOpen && (
                <SetImageDialog open={imageOpen} onOpenChange={setImageOpen} cluster={cluster} path={itemPath(def, ns, name)} />
              )}
              {rolloutOpen && (
                <RolloutConfirmDialog open onOpenChange={setRolloutOpen} cluster={cluster} path={itemPath(def, ns, name)} paused={deployPaused === true} />
              )}
              {exposeOpen && (
                <ExposeDialog
                  open={exposeOpen}
                  onOpenChange={setExposeOpen}
                  cluster={cluster}
                  ns={ns}
                  def={def}
                  name={name}
                  onCreated={() => {
                    setExposeOpen(false)
                    navigate(`/c/${encodeURIComponent(cluster ?? '')}/r/Service/${encodeURIComponent(ns)}/${encodeURIComponent(name)}`)
                  }}
                />
              )}
              {logsOpen && (
                <WorkloadLogsDialog open={logsOpen} onOpenChange={setLogsOpen} cluster={cluster} ns={ns} path={itemPath(def, ns, name)} name={name} />
              )}
              {/* 问 AI：诊断请求进悬浮面板（上下文由路由自动注入，见 askBus） */}
              <Button
                variant="ghost"
                onClick={() => askAi(t('ai:askDiagnose'))}
              >
                <MessageSquareText className="size-3.5" />
                {t('res:askAi')}
              </Button>
              <GatedButton
                allowed={canUpdate}
                reason={deniedReason(checks[0])}
                variant="outline"
                onClick={() => {
                  setTab('yaml')
                  startEdit()
                }}
              >
                <PencilLine className="size-3.5" />
                {t('res:editYaml')}
              </GatedButton>
              <GatedButton allowed={canDelete} reason={deniedReason(checks[1])} variant="ghost" destructive onClick={() => setConfirmDelete(true)}>
                <Trash2 className="size-3.5" />
                {t('res:delete')}
              </GatedButton>
            </>
          )}
        </div>
      </div>

      {parsed?.metadata.deletionTimestamp && (
        // 卡在 Terminating 是最常见的「删了没动静」困惑：把 finalizer 名单和处置指向摊开，
        // 而不是让人对着转圈详情猜（finalizer 是别的控制器写的，UI 不代删——那是危险写）
        <Alert variant="destructive" className="mb-2">
          <AlertTitle>{t('res:deletingStuckTitle')}</AlertTitle>
          <AlertDescription>
            {tf('res:deletingStuck', { time: String(parsed.metadata.deletionTimestamp).slice(0, 19).replace('T', ' ') })}
            {(() => {
              const fz = (parsed.metadata as unknown as { finalizers?: string[] }).finalizers ?? []
              return fz.length > 0 ? ` finalizers: ${fz.join(', ')}` : ` — finalizer ${t('res:noFinalizerHint')}`
            })()}
          </AlertDescription>
        </Alert>
      )}

      <Tabs value={tab} onValueChange={v => setTab(v as DetailTab)} className="flex min-h-0 flex-1 flex-col">
        <TabsList variant="line" className="mb-3 w-full justify-start border-b">
          <TabsTrigger value="overview" className="flex-none">
            {t('res:tabOverview')}
          </TabsTrigger>
          {canRelated && (
            <TabsTrigger value="related" className="flex-none">
              {t('res:tabRelated')}
            </TabsTrigger>
          )}
          {canRevisions && (
            <TabsTrigger value="revisions" className="flex-none">
              {t('res:tabRevisions')}
            </TabsTrigger>
          )}
          {canEvents && (
            <TabsTrigger value="events" className="flex-none">
              {t('res:tabEvents')}
            </TabsTrigger>
          )}
          <TabsTrigger value="yaml" className="flex-none">
            YAML
          </TabsTrigger>
        </TabsList>

        {applyError && tab === 'yaml' && (
          <div className="mb-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-[13px] text-destructive">
            {applyError}
          </div>
        )}
        <TabsContent value="overview" className={TAB_CONTENT_CLS}>
          <Overview yamlText={yamlText} def={def} cluster={cluster} ns={ns} name={name} consumers={consumers} inventory={nsInventory} />
        </TabsContent>
        {parsed && canRelated && (
          <TabsContent value="related" className={TAB_CONTENT_CLS}>
            <TopologyTab
              cluster={cluster}
              ns={ns}
              kind={def.kind}
              name={name}
              owners={parsed.metadata.ownerReferences as { apiVersion?: string; kind: string; name: string }[] | undefined}
              matchLabels={relatedMatchLabels}
              refs={relatedRefs}
              refsPending={relatedRefsPending}
              refsError={relatedRefsError}
              refsEmptyNote={relatedRefsEmptyNote}
            />
          </TabsContent>
        )}
        {def.scope === 'namespaced' && ns !== 'cluster' && REVISION_KINDS[def.kind] && (
          <TabsContent value="revisions" className={TAB_CONTENT_CLS}>
            <RevisionsTab def={def} cluster={cluster} ns={ns} name={name} rollbackPrev={rollbackPrevReq} onRollbackPrevHandled={() => setRollbackPrevReq(false)} />
          </TabsContent>
        )}
        {def.scope === 'namespaced' && ns !== 'cluster' && (
          <TabsContent value="events" className={TAB_CONTENT_CLS}>
            <EventsTab cluster={cluster} ns={ns} name={name} kind={def.kind} />
          </TabsContent>
        )}
        <TabsContent value="yaml" className={TAB_CONTENT_CLS}>
          <div>
            {editing && (
              <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[13px] text-muted-foreground">
                <PencilLine className="size-3.5" />
                {t('res:editingHint')}
              </div>
            )}
            {editing ? (
              <div className="space-y-2">
                <YamlEditor
                  value={draft}
                  onChange={setDraft}
                  title={`${def.kind}/${name}`}
                  filename={`${def.kind.toLowerCase()}-${name}.yaml`}
                />
                <YamlDiff base={yamlText} draft={draft} />
              </div>
            ) : (
              <YamlView yamlText={yamlText} kind={def.kind} name={name} />
            )}
          </div>
        </TabsContent>
      </Tabs>

      <AlertDialog open={conflict} onOpenChange={setConflict}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('res:resourceChangedTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('res:resourceChangedDesc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('res:cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={reloadYaml}>
              {t('res:reload')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="whitespace-nowrap">{tf('res:deleteTitle', { name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {def.kind === 'Namespace' ? (
                <>
                  {/* NS 专用后果文案（P0-4）：通用 res:deleteDesc 与删 CM 同文，给不了
                      「蒸发整个分区」的任何犹豫材料——整段替换 */}
                  <span className="block">{t('sys:nsDeleteDesc')}</span>
                  {/* 清点行：只列确证计数（在途/失败 kind 不进句、绝不猜 0）；
                      有任何非零即出，不等全部到手；全零且全部到手才说「为空」 */}
                  {(() => {
                    const known = nsInventory.filter(x => x.count != null)
                    const nonZero = known.filter(x => (x.count ?? 0) > 0)
                    if (nonZero.length > 0)
                      return (
                        <span className="mt-1.5 block text-caution">
                          {tf('sys:nsDeleteCascade', { items: nonZero.map(x => `${x.def.label} ${x.count}`).join(' · ') })}
                        </span>
                      )
                    if (known.length === NS_INVENTORY_KINDS.length)
                      return <span className="mt-1.5 block">{t('sys:nsDeleteEmpty')}</span>
                    return null
                  })()}
                  {/* 硬提示：不依赖任何异步数据，点确认前必然可见 */}
                  <span className="mt-1.5 block text-caution">{t('sys:nsDeleteTerminating')}</span>
                </>
              ) : (
                <>
              {tf('res:deleteDesc', { kind: def.kind, name })}
              {/* 后果行（P1#4）：引用数只报确证结果——在途/失败时沉默，绝不猜 0 */}
              {(def.kind === 'ConfigMap' || def.kind === 'Secret') && !consumersLoading && consumersError === null && (
                <span className={cn('mt-1.5 block', consumerWorkloads.length > 0 && 'text-caution')}>
                  {tf('res:deleteRefCount', { n: consumerWorkloads.length })}
                </span>
              )}
              {pvcVolumeName !== '' && (pvQ.isPending ? (
                <span className="mt-1.5 block" role="note" aria-busy="true">{t('res:pvLoading')}</span>
              ) : pvQ.isSuccess ? (
                <span className={cn('mt-1.5 block', reclaimPolicy === 'Delete' && 'text-caution')}>
                  {reclaimPolicy === 'Delete' || reclaimPolicy === 'Retain'
                    ? tf('res:deletePvcBound', {
                        pv: pvcVolumeName,
                        policy: reclaimPolicy,
                        effect: reclaimPolicy === 'Delete' ? t('res:reclaimDeleteEffect') : t('res:reclaimRetainEffect'),
                      })
                    : tf('res:deletePvcBoundShort', { pv: pvcVolumeName, policy: reclaimPolicy || '?' })}
                </span>
              ) : (
                <span className="mt-1.5 block text-caution">
                  {tf('res:queryFailed', { msg: pvQ.error?.message ?? t('res:unknownError') })}
                </span>
              ))}
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('res:cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={deleting} onClick={() => void doDelete()}>
              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              {t('res:delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <CreateResourceDialog
        open={cloneOpen}
        onOpenChange={setCloneOpen}
        cluster={cluster}
        ns={def.scope === 'namespaced' && ns !== 'cluster' ? ns : undefined}
        allDefs={cloneDefMap}
        initialText={cloneYaml}
        cloneSource={{ kind: def.kind, name }}
      />
    </div>
  )
}

/** 概览：状态（关键数字 + 条件）/ 详情 / Labels / Annotations 四卡，与 Pod/Node 详情页同一套卡片语言 */
function Overview({
  yamlText,
  def,
  cluster,
  ns,
  name,
  consumers,
  inventory,
}: {
  yamlText: string
  def: AnyResourceDef
  cluster: string
  ns: string
  name: string
  /** CM/Secret/SA 消费者索引（DetailBody 的单次 hook 结果，关联 tab 同数据源） */
  consumers: ConfigConsumersState
  /** NS 内容清点（DetailBody 的 useQueries 结果，删除确认清点行同数据源）；非 NS 不使用 */
  inventory: NsInventoryItem[]
}) {
  const t = useT()
  const obj = useMemo(() => {
    try {
      return parse(yamlText) as YamlDoc
    } catch {
      return null
    }
  }, [yamlText])
  if (!obj) return <div className="text-[13px] text-muted-foreground">{t('res:yamlParseFailed')}</div>
  const m = obj.metadata
  const labels = Object.entries(m.labels ?? {})
  const annotations = Object.entries(m.annotations ?? {})
  // 系统托管标签折成 +N chip：pod-template-hash 这类每次滚动都换值，全量摊开
  // 会把真正要看的归属标签挤出视线（判定口径同 PodSpecSection 的同名正则）
  const sysLabels: [string, string][] = []
  const userLabels = labels.filter(([k, v]) => {
    const sys = SYS_SELECTOR_RE.test(k) || SYS_SELECTOR_RE.test(String(v))
    if (sys) sysLabels.push([k, v])
    return !sys
  })
  const head = statusHeadline(obj, t)
  const statusEntries = statusScalars(obj)
  const conditions = statusConditions(obj)
  // Service 端口（Kube-Proxy 直访入口）；Pod 走专用详情页
  const svcPorts: { port: number; name?: string; protocol?: string }[] =
    def.kind === 'Service' && ns !== 'cluster'
      ? ((obj as unknown as { spec?: { ports?: { port: number; name?: string; protocol?: string }[] } }).spec?.ports ?? [])
      : []

  return (
    <div className="space-y-3 pb-4">
      {/* Ingress 诚实信号置顶：class/TLS secret 缺失是「这条规则根本不会被处理」级别的事实 */}
      {def.kind === 'Ingress' && ns !== 'cluster' && (
        <IngressHonestyAlerts cluster={cluster} ns={ns} obj={obj as unknown as Record<string, unknown>} />
      )}
      {svcPorts.length > 0 && (
        <PortLinks cluster={cluster} ns={ns} name={name} kind="Service" ports={svcPorts} />
      )}
      <div className="space-y-3">
        {/* 三源全空的状态卡是纯噪声（大量 CR/ConfigMap 本就没有 status）：整卡不渲染 */}
        {(head || statusEntries.length > 0 || conditions.length > 0) && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('res:statusTitle')}</SectionTitle>
            {head && (
              <div className="mb-3 flex items-baseline gap-2">
                <span className={cn('text-2xl leading-none font-medium tabular-nums', head.tone !== 'muted' && toneText[head.tone])}>
                  <FlashVal v={head.value}>{head.value}</FlashVal>
                </span>
                {head.label && <span className="text-[13px] text-muted-foreground">{t(head.label)}</span>}
                <span className={cn('size-2 self-center rounded-full', toneDot[head.tone])} />
              </div>
            )}
            {statusEntries.length > 0 && (
              <dl className="grid grid-cols-1 gap-x-8 gap-y-0 text-[13px] leading-5 sm:grid-cols-2">
                {statusEntries.map(([k, v]) => (
                  <Item key={k} k={k} v={v} mono vClass={k === 'failed' && Number(v) > 0 ? toneText.negative : undefined} />
                ))}
              </dl>
            )}
            {conditions.length > 0 && (
              <div className={cn('space-y-1', (head || statusEntries.length > 0) && 'mt-3')}>
                {conditions.map(c => {
                  // Failed/FailureTarget=True 是事故本身不是「就绪」——True 不再一律绿
                  const bad = conditionBad(c.type, c.status)
                  return (
                  <div key={c.type} className={cn('flex items-center gap-3 rounded-md border px-3 py-2 text-[13px]', bad && 'border-l-2 border-l-negative/70 bg-negative/[0.04]')}>
                    <span className="w-32 shrink-0 truncate font-medium" title={c.type}>
                      {c.type}
                    </span>
                    <span className={cn('w-12 shrink-0', bad ? toneText.negative : c.status === 'True' ? toneText.positive : 'text-muted-foreground')}>
                      <FlashVal v={c.status}>{c.status}</FlashVal>
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-muted-foreground"
                      title={[c.reason, c.message].filter(Boolean).join(': ')}
                    >
                      {c.reason && <span className="mr-2 font-medium">{c.reason}</span>}
                      {c.message}
                    </span>
                  </div>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>
        )}

        {/* Endpoints 详情：subsets 直接来自对象本身，此前概览只剩元数据（空壳） */}
        {def.kind === 'Endpoints' && ns !== 'cluster' && (
          <EndpointsSubsetsCard cluster={cluster} ns={ns} obj={obj as unknown as Record<string, unknown>} />
        )}
        {/* Ingress rules/tls 结构化：host/path/backend 一眼可读，不看 YAML 能懂流量入口 */}
        {def.kind === 'Ingress' && ns !== 'cluster' && (
          <IngressTrafficCard cluster={cluster} ns={ns} obj={obj as unknown as Record<string, unknown>} />
        )}
        {/* ResourceQuota 用量结构化（P1-7）：hard/used 逐指标「已用/上限+水位」行直读，
            概览不再把配额核心事实压成规格字段卡的截断 JSON 串（FlatOrService 同步摘除 hard） */}
        {def.kind === 'ResourceQuota' && (
          <QuotaUsageCard obj={obj as unknown as Record<string, unknown>} />
        )}
        {/* CronJob 执行卡（P0）：人话状态摘要（上次调度/最近成功/运行中）+ 最近执行列表，
            补上「列表有、详情没有」的执行史倒挂；置于 Pod 规格前——cron 用户先关心跑没跑成 */}
        {def.kind === 'CronJob' && ns !== 'cluster' && (
          <CronRunsCard cluster={cluster} ns={ns} obj={obj as unknown as CronRunsDoc} />
        )}

        {/* RB/CRB 绑定双卡（RBAC Top3#1）：roleRef/subjects 是该对象的全部意义，此前概览
            只剩元数据、事实只在 YAML 页签；数据就在对象自身，零新增请求 */}
        {(def.kind === 'RoleBinding' || def.kind === 'ClusterRoleBinding') && (
          <RbacBindingCards cluster={cluster} ns={ns} obj={obj as unknown as RbacBindingDoc} />
        )}
        {/* Role/CR 授权规则卡（RBAC Top3#2）：「view 到底给了什么权限」直读，不看 YAML */}
        {(def.kind === 'Role' || def.kind === 'ClusterRole') && (
          <RbacRulesCard obj={obj as unknown as RbacRoleDoc} />
        )}

        {/* Service「后端端点」：就绪数与地址来自同名 Endpoints（ExternalName 型无 Endpoints 对象，不预警不误导）。
            排在规格卡之前（P2-③）：Service 页的信息优先级是「能不能访问」>「配置是什么」 */}
        {def.kind === 'Service' && ns !== 'cluster' && (obj.spec as { type?: string } | undefined)?.type !== 'ExternalName' && (
          <ServiceEndpointsCard cluster={cluster} ns={ns} name={name} />
        )}

        {/* 消费者卡（P0#1）：状态卡后、规格区前——改配置/删对象前要先知道「谁在用它」；
            骨架/报错/「无工作负载引用」三态由卡内诚实渲染 */}
        {CONFIG_CONSUMER_KINDS[def.kind] && ns !== 'cluster' && (
          <ConfigConsumersCard cluster={cluster} consumers={consumers} />
        )}

        {/* SA 权限摘要卡（RBAC Top3#3）：消费者卡答「谁用它」，本卡答「它能干什么」——
            JTBD-1 断头动线在详情页闭环 */}
        {def.kind === 'ServiceAccount' && ns !== 'cluster' && (
          <SaPermsCard cluster={cluster} ns={ns} name={name} />
        )}

        {/* NS 内容清点（P1-5）：「这里面有什么」在概览 0 击可读，替代元数据壳独占首屏。
            每 kind 独立查询独立渲染（数据到手一个渲染一个，整卡不等齐）：骨架=在途、
            '-'=查询失败（不造 0）、数字=真实计数（含真 0）。kind 名链到对应 ns 过滤列表 */}
        {def.kind === 'Namespace' && (
          <Card>
            <CardContent className="pt-3">
              <SectionTitle>{t('sys:nsInventoryTitle')}</SectionTitle>
              <div className="divide-y">
                {inventory.map(row => (
                  <div key={row.def.kind} className="flex items-center justify-between gap-3 py-1.5 text-[13px]">
                    <Link
                      to={listRoute(row.def, cluster, name)}
                      className="min-w-0 truncate font-medium hover:underline"
                      title={`${row.def.label} · ${name}`}
                    >
                      {row.def.label}
                    </Link>
                    {row.pending ? (
                      <Skeleton className="h-3 w-8 shrink-0 rounded-sm" aria-label={t('sys:loading')} />
                    ) : row.failed ? (
                      <span className="shrink-0 text-muted-foreground" title={t('sys:nsStatsFailed')}>-</span>
                    ) : (
                      <span className={cn('shrink-0 font-mono text-xs tabular-nums', row.count === 0 && 'text-muted-foreground')}>
                        {row.count}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}

        {/* 语义密度上移至状态之后：13" 首屏必须能看到「跑什么版本/探针/配额」，
            UID/resourceVersion 这类低频追溯字段让位（评审外围建议 A） */}
        <PodSpecSection obj={obj as unknown as Record<string, unknown>} />

        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('res:detailsTitle')}</SectionTitle>
            <dl className="grid grid-cols-1 gap-x-8 gap-y-0 text-[13px] leading-5 sm:grid-cols-2">
              <Item k={t('res:rowCreatedAt')} v={fmtCreated(obj)} />
              <Item k={t('res:rowNs')} v={m.namespace} />
              {HPA_TARGET_KINDS[def.kind] && ns !== 'cluster' && (
                <HpaOwnerRow cluster={cluster} ns={ns ?? ''} kind={def.kind} name={name ?? ''} />
              )}
              <Item k="UID" v={m.uid} mono />
              <Item k="resourceVersion" v={m.resourceVersion} mono />
              {m.ownerReferences?.[0] && (
                <Item
                  k={t('res:rowOwner')}
                  v={`${m.ownerReferences[0].kind}/${m.ownerReferences[0].name}`}
                />
              )}
            </dl>
          </CardContent>
        </Card>
      </div>

      <div className="space-y-3">
        {labels.length > 0 && (
          <Card>
            <CardContent className="pt-3">
              <SectionTitle>{tf('res:labelsCount', { n: labels.length })}</SectionTitle>
              <div className="flex flex-wrap gap-1.5">
                {userLabels.map(([k, v]) => (
                  <Badge key={k} variant="secondary" className="max-w-full truncate font-mono" title={`${k}=${v}`}>
                    {k}={v}
                  </Badge>
                ))}
                {sysLabels.length > 0 && (
                  <Badge variant="outline" className="shrink-0 cursor-help text-muted-foreground" title={sysLabels.map(([k, v]) => `${k}=${v}`).join('、')}>
                    +{sysLabels.length} {t('res:sysTags')}
                  </Badge>
                )}
              </div>
            </CardContent>
          </Card>
        )}
        {annotations.length > 0 && (
          <Card>
            <CardContent className="pt-3">
              <SectionTitle>{tf('res:annotationsCount', { n: annotations.length })}</SectionTitle>
              <div className="space-y-1 text-[13px]">
                {annotations.map(([k, v]) => (
                  <div key={k} className="grid grid-cols-[minmax(0,380px)_minmax(0,1fr)] gap-2">
                    <span className="truncate font-mono text-muted-foreground" title={k}>
                      {k}
                    </span>
                    <span className="break-words [overflow-wrap:anywhere] font-mono" title={v}>
                      {v.length > 160 ? v.slice(0, 160) + '…' : v}
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Secret：data 各键 base64 解码视图（掩码/展开/复制，仅本机解码） */}
      {obj.kind === 'Secret' && <SecretValues obj={obj as unknown as Record<string, unknown>} />}

      {/* ConfigMap：data 明文卡（与 Secret 解码卡对称，P0#2：概览直接读值，不必进编辑弹窗） */}
      {obj.kind === 'ConfigMap' && <ConfigMapValues obj={obj as unknown as Record<string, unknown>} />}

      {/* 变更追溯（managedFields）：全 kind 通用，看各控制器/客户端最后一次写入时间 */}
      <ChangeTraceCard cluster={cluster} path={itemPath(def, ns, name)} />
    </div>
  )
}

/**
 * 工作负载类关键数字（状态卡头图）：
 * Deployment/StatefulSet/ReplicaSet → readyReplicas/spec.replicas；
 * DaemonSet → numberReady/desiredNumberScheduled；Job → succeeded/completions。
 * 其余 kind 无头图，只显示状态字段。
 * tone：失败锚（failed>0 且无一成功——Job 的 0/1 此前与「还在跑」不可分，失败计数
 * 只埋在状态标量区）→ negative「失败」；就绪未满 → caution；暂停的 Deployment 读数
 * 再满也不再收敛 → caution（amber 提醒「别等它」）。
 */
function statusHeadline(obj: YamlDoc, t: (key: string) => string): { value: string; label: string; tone: Tone } | null {
  const st = obj.status as Record<string, unknown> | undefined
  const n = (v: unknown) => (typeof v === 'number' ? v : null)
  if (!st || !obj.kind) return null
  if ((n(st.failed) ?? 0) > 0 && (n(st.succeeded) ?? 0) === 0)
    return { value: t('res:colFailed'), label: '', tone: 'negative' }
  let head: { value: string; label: string; tone: Tone } | null = null
  if (obj.kind === 'Deployment' || obj.kind === 'StatefulSet' || obj.kind === 'ReplicaSet') {
    const total = n(obj.spec?.replicas) ?? n(st.replicas)
    if (total != null) {
      const ready = n(st.readyReplicas) ?? 0
      // CrashLoop 与「刚建还没起」都藏在 Available=False 里:ready<total 且 Available=False → 整卡红,不是黄锚灰行
      const availFalse = ((st.conditions ?? []) as { type?: string; status?: string }[]).some(c => c.type === 'Available' && c.status === 'False')
      head = { value: `${ready}/${total}`, label: 'res:readyLabel', tone: ready >= total ? 'positive' : availFalse ? 'negative' : 'caution' }
    }
  }
  if (obj.kind === 'DaemonSet') {
    const total = n(st.desiredNumberScheduled)
    if (total != null) {
      const ready = n(st.numberReady) ?? 0
      head = { value: `${ready}/${total}`, label: 'res:readyLabel', tone: ready < total ? 'caution' : 'positive' }
    }
  }
  if (obj.kind === 'Job') {
    const done = n(st.succeeded)
    if (done != null) {
      const total = n(obj.spec?.completions) ?? 1
      head = { value: `${done}/${total}`, label: 'res:succeededLabel', tone: done >= total ? 'positive' : 'muted' }
    }
  }
  if (!head) return null
  if ((obj.spec as { paused?: unknown } | undefined)?.paused === true && head.tone === 'positive')
    head = { ...head, tone: 'caution' }
  return head
}

/** status 的标量字段（conditions 单独成块）：标量数组逗号拼接，嵌套对象 JSON 化（如 PVC capacity） */
function statusScalars(obj: YamlDoc): [string, string][] {
  const st = obj.status
  if (!st || typeof st !== 'object') return []
  const out: [string, string][] = []
  for (const [k, v] of Object.entries(st as Record<string, unknown>)) {
    if (k === 'conditions' || v == null) continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? fmtTime(v) : String(v)
      out.push([k, s])
    }
    else if (Array.isArray(v)) {
      if (v.length > 0 && v.every(x => typeof x === 'string' || typeof x === 'number')) out.push([k, v.join(', ')])
    } else if (typeof v === 'object') {
      // 空对象/空数组=还没发生（loadBalancer {}、uncountedTerminatedPods {}）：占行只会成残渣
      const o = JSON.stringify(v)
      // ResourceQuota 的 hard/used 是配额卡片的结构化事实（「配额用量」逐行+水位），
      // 状态卡不再复读成截断 JSON 串（截断的账面=读不了的账面，P1-7）
      if (obj.kind === 'ResourceQuota' && (k === 'hard' || k === 'used')) continue
      if (o !== '{}' && o !== '[]') out.push([k, o])
    }
  }
  return out
}

function statusConditions(obj: YamlDoc): { type: string; status: string; reason?: string; message?: string }[] {
  const st = obj.status as { conditions?: unknown } | undefined
  return Array.isArray(st?.conditions) ? (st!.conditions as { type: string; status: string; reason?: string; message?: string }[]) : []
}

/** 详情/状态行：key 左、value 右（与 Pod/Node 详情页 Item 同款）；长值 truncate + title */
function Item({ k, v, mono, vClass }: { k: string; v?: string | ReactNode; mono?: boolean; vClass?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2">
      <dt className="shrink-0 text-muted-foreground" title={k}>
        {k}
      </dt>
      <dd className={cn('min-w-0 truncate leading-5', mono && 'font-mono text-xs', vClass)} title={typeof v === 'string' ? v : undefined}>
        {v ?? '-'}
      </dd>
    </div>
  )
}

/** useFlash 接线点：watch/重查数据真实变化时 currentColor 闪一下（静态文本勿接） */
function FlashVal({ v, children }: { v: unknown; children: ReactNode }) {
  const { flash, onEnd } = useFlash(v)
  return (
    <span data-flash={flash || undefined} onAnimationEnd={onEnd}>
      {children}
    </span>
  )
}

/** 系统托管标签判定（与 PodSpecSection 的同名正则同源） */
const SYS_SELECTOR_RE = /(controller-uid|pod-template-hash|pod-index|batch\.kubernetes\.io|apps\.kubernetes\.io)/

/** 事件 tab：watch 该对象相关事件（fieldSelector involvedObject.name） */
function EventsTab({ cluster, ns, name, kind }: { cluster: string; ns: string; name: string; kind: string }) {
  const { lang } = useLang()
  const t = useT()
  const { items, reconnecting, error } = useWatch<Event>({
    cluster,
    path: `/api/v1/namespaces/${ns}/events`,
    // kind 必须入 fieldSelector：同 ns 同名异 kind（Deployment 与 Service 同名
    // 是常见命名习惯）否则两页事件互串，排障时被误导
    params: { fieldSelector: `involvedObject.name=${name},involvedObject.kind=${kind}` },
  })
  const byTime = (a: (typeof items)[number], b: (typeof items)[number]) => (b.lastTimestamp ?? '').localeCompare(a.lastTimestamp ?? '')
  const warnings = items.filter(e => e.type === 'Warning').sort(byTime)
  const normals = items.filter(e => e.type === 'Normal').sort(byTime)
  const rows = [...warnings, ...normals]

  if (reconnecting) return <div className="p-4 text-[13px] text-muted-foreground">{t('res:eventsReconnecting')}</div>
  // 403/网络失败渲染成「无事件」假空态会直接误导排障（事件恰恰是无权限时最想看的）
  if (error != null && rows.length === 0)
    return (
      <Alert variant="destructive" className="my-2">
        <AlertTitle>{t('res:listError')}</AlertTitle>
        <AlertDescription>{tf('res:loadFailed', { msg: error })}</AlertDescription>
      </Alert>
    )
  if (rows.length === 0)
    return (
      <div className="flex h-full min-h-32 items-center justify-center text-[13px] text-muted-foreground">
        {t('res:noEvents')}
      </div>
    )

  return (
    <div className="space-y-1.5 pb-4">
      {rows.map(e => (
        <div
          key={e.metadata.uid}
          className={cn(
            'rounded-md border p-2 text-[13px]',
            e.type === 'Warning'
              ? 'border-caution/30 bg-caution/5'
              : 'border-border/50',
          )}
        >
          <div className="flex items-center gap-2">
            <span
              className={cn(
                'w-14 shrink-0',
                e.type === 'Warning' ? 'text-caution' : 'text-muted-foreground',
              )}
            >
              {eventTypeLabel(e.type, lang)}
            </span>
            <span className="min-w-0 truncate font-medium" title={e.reason}>
              {eventReasonLabel(e.reason, lang)}
            </span>
            {e.count && e.count > 1 && <span className="shrink-0 tabular-nums text-muted-foreground">×{e.count}</span>}
            <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
              {fmtTime(e.lastTimestamp)}
            </span>
          </div>
          <div className="mt-1 break-words">{e.message}</div>
        </div>
      ))}
    </div>
  )
}

/** 资源不存在（404）：明确空态 + 返回链接 */
function NotFoundState({ title, desc, to }: { title: string; desc: string; to?: string }) {
  const t = useT()
  return (
    <div className="flex h-full items-center justify-center">
      <Empty className="gap-3">
        <EmptyHeader className="gap-2">
          <EmptyMedia variant="icon">
            <FileQuestion />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription className="text-[13px]">{desc}</EmptyDescription>
        </EmptyHeader>
        {to && (
          <EmptyContent className="gap-2">
            <Button variant="outline" size="sm" asChild>
              <Link to={to}>{t('res:backToList')}</Link>
            </Button>
          </EmptyContent>
        )}
      </Empty>
    </div>
  )
}

/** 可作为 HPA scaleTargetRef 的 kind */
const HPA_TARGET_KINDS: Record<string, true> = { Deployment: true, StatefulSet: true, DaemonSet: true, ReplicaSet: true }

/** 详情页 → 管它的 HPA 反查（伸缩入口与容量真相之间此前只能凭名字去「其他资源」猜） */
function HpaOwnerRow({ cluster, ns, kind, name }: { cluster: string; ns: string; kind: string; name: string }) {
  const t = useT()
  const q = useQuery({
    queryKey: ['wl-hpa', cluster, ns],
    queryFn: async () => {
      const p = (v: string) => `/apis/autoscaling/${v}/namespaces/${ns}/horizontalpodautoscalers`
      try {
        return await list(cluster, p('v2'))
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return await list(cluster, p('v1'))
        throw e
      }
    },
    staleTime: 30_000,
    retry: 0,
  })
  const owner = (q.data?.items ?? []).find(
    (h: K8sObject & { spec?: { scaleTargetRef?: { kind?: string; name?: string } } }) =>
      h.spec?.scaleTargetRef?.kind === kind && h.spec?.scaleTargetRef?.name === name,
  )
  if (owner?.metadata?.name)
    return (
      <Item
        k={t('sys:hpaChip')}
        v={
          <NavLink to={detailRoute(RESOURCE_MAP['HorizontalPodAutoscaler'], cluster, ns, owner.metadata.name)} className="font-mono text-xs hover:underline">
            {owner.metadata.name}
          </NavLink>
        }
      />
    )
  // P2-3：查询失败此前和「确证无 HPA」一起 return null——HPA 卡在这行直接消失，
  // 同页其余卡都有报错分支，唯独这里塌成假安静。改 '-' + title 点名失败
  // （同 SaPermsCard「读取失败：{msg}」口径）；在途仍不占行（未知≠没有，行缺失是诚实等待位）
  if (q.isError)
    return (
      <Item
        k={t('sys:hpaChip')}
        v={
          <span className="text-muted-foreground" title={tf('sys:hpaListFailed', { msg: q.error?.message ?? t('res:unknownError') })}>
            -
          </span>
        }
      />
    )
  return null
}

// ---- CronJobs 执行历史卡（P0，JTBD-3 主路径）----

/** CronJob 执行卡读到的字段（api/types 的 CronJob 缺 lastSuccessTime/active，就地声明） */
interface CronRunsDoc extends K8sObject {
  status?: {
    lastScheduleTime?: string
    lastSuccessTime?: string
    /** 在跑 Job 的 ObjectReference 数组：generic statusScalars 会跳过对象数组，这里数个数 */
    active?: unknown[]
  }
}

/** 反查到的 Job 用到的字段（K8sObject 不带 spec/status，batch/v1 Job 形状就地声明） */
interface RunJob extends K8sObject {
  spec?: { suspend?: boolean }
  status?: {
    conditions?: { type?: string; status?: string }[]
    startTime?: string
    completionTime?: string
  }
}

type RunState = 'succeeded' | 'failed' | 'suspended' | 'running'

const RUN_STATE_META: Record<RunState, { labelKey: string; tone: Tone }> = {
  succeeded: { labelKey: 'res:succeededLabel', tone: 'positive' },
  failed: { labelKey: 'res:colFailed', tone: 'negative' },
  suspended: { labelKey: 'res:valSuspended', tone: 'caution' },
  running: { labelKey: 'sys:jobRunning', tone: 'muted' },
}

/**
 * Job 三态判定（+手动暂停）：conditions Complete/Failed 为准而非 failed 计数——
 * backoffLimit 内 failed>0 仍在重试的 Job 说「失败」是造假。
 */
function jobRunState(j: RunJob): RunState {
  const conds = j.status?.conditions ?? []
  if (conds.some(c => c.type === 'Complete' && c.status === 'True')) return 'succeeded'
  if (conds.some(c => c.type === 'Failed' && c.status === 'True')) return 'failed'
  if (j.spec?.suspend === true) return 'suspended'
  return 'running'
}

/** 执行时长：完成-开始（在跑的按当下钟，会随刷新变，与 age 列同语义）；无开始时间不编 */
function runDuration(start?: string, end?: string): string | null {
  if (!start) return null
  const ms = (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime()
  if (!Number.isFinite(ms) || ms < 0) return null
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ''}`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`
}

/**
 * CronJob 概览执行卡：状态摘要（上次调度/最近成功/运行中——数据在当前对象 status 里，
 * 零新增请求）+ 最近执行列表（列 ns 的 Jobs 客户端反查，同 HpaOwnerRow 套路：
 * K8s≥1.27 调度 Job 带 batch.kubernetes.io/controller-uid=<cj uid> 标签，面板手动
 * 触发的 Job 只挂 ownerRef——两路都认，否则「立即触发」那条会在自己的卡上失踪）。
 */
function CronRunsCard({ cluster, ns, obj }: { cluster: string; ns: string; obj: CronRunsDoc }) {
  const t = useT()
  const st = obj.status
  const jobsQ = useQuery({
    queryKey: ['cron-runs', cluster, ns],
    queryFn: () => list<RunJob>(cluster, `/apis/batch/v1/namespaces/${encodeURIComponent(ns)}/jobs`),
    staleTime: 30_000,
    retry: 0,
  })
  const runs = useMemo(() => {
    const uid = obj.metadata.uid
    const isRun = (j: RunJob) =>
      (j.metadata.labels?.['batch.kubernetes.io/controller-uid'] ?? '') === uid ||
      (j.metadata.ownerReferences ?? []).some(r => r.kind === 'CronJob' && r.name === obj.metadata.name)
    const sortKey = (j: RunJob) => j.status?.startTime ?? j.metadata.creationTimestamp ?? ''
    return (jobsQ.data?.items ?? [])
      .filter(isRun)
      .sort((a, b) => sortKey(b).localeCompare(sortKey(a)))
  }, [jobsQ.data, obj.metadata.uid, obj.metadata.name])

  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('res:cronRunsTitle')}</SectionTitle>
        <dl className="grid grid-cols-1 gap-x-8 gap-y-0 text-[13px] leading-5 sm:grid-cols-3">
          <Item k={t('res:colLastSchedule')} v={fmtTime(st?.lastScheduleTime)} />
          <Item k={t('sys:lastSuccess')} v={st?.lastSuccessTime ? fmtTime(st.lastSuccessTime) : t('sys:neverSucceeded')} />
          <Item k={t('res:cronActiveRuns')} v={String(st?.active?.length ?? 0)} />
        </dl>
        {jobsQ.isPending ? (
          // 数据未到给骨架：此刻显示「暂无执行记录」是拿未知冒充没有（诚实原则）
          <div className="mt-3 space-y-1.5" aria-busy>
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full opacity-60" />
          </div>
        ) : jobsQ.isError ? (
          // 403/网络失败绝不塌成假空态——无权限看 Jobs 恰是最需要执行史的时刻
          <Alert variant="destructive" className="mt-3">
            <AlertTitle>{t('res:listError')}</AlertTitle>
            <AlertDescription>
              {tf('res:loadFailed', { msg: jobsQ.error instanceof Error ? jobsQ.error.message : String(jobsQ.error) })}
            </AlertDescription>
          </Alert>
        ) : runs.length === 0 ? (
          <div className="mt-2 text-[13px] text-muted-foreground">{t('res:cronNoRuns')}</div>
        ) : (
          <div className="mt-3 space-y-1.5">
            {runs.map(j => {
              const meta = RUN_STATE_META[jobRunState(j)]
              const dur = runDuration(j.status?.startTime, j.status?.completionTime)
              return (
                <div key={j.metadata.uid} className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-[13px]">
                  <span className={cn('size-2 shrink-0 rounded-full', toneDot[meta.tone])} />
                  <Link
                    to={detailRoute(RESOURCE_MAP.Job, cluster, ns, j.metadata.name)}
                    className="min-w-0 truncate font-mono text-xs hover:underline"
                    title={j.metadata.name}
                  >
                    {j.metadata.name}
                  </Link>
                  <span className={cn('shrink-0', toneText[meta.tone])}>{t(meta.labelKey)}</span>
                  <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                    {fmtTime(j.status?.startTime)} → {j.status?.completionTime ? fmtTime(j.status.completionTime) : '…'}
                    {dur ? ` · ${dur}` : ''}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// ---- 网络 P0（PM 审计 Top2/Top3）：Endpoints subsets / Service 后端端点卡 / Ingress 诚实信号 ----

/** caution 警示条：诚实信号统一样式（颜色全走 token，与编辑器 lossy 告警同系） */
function CautionBanner({ children }: { children: ReactNode }) {
  return (
    <Alert className="border-caution/40 bg-caution/10 text-caution *:[svg]:text-caution">
      <AlertTriangle className="size-4" />
      <AlertDescription className="text-caution">{children}</AlertDescription>
    </Alert>
  )
}

// —— Endpoints subsets（Service 卡与 Endpoints 详情共用） ——

interface EpsTargetRef { kind?: string; name?: string; namespace?: string }
interface EpsAddress { ip?: string; nodeName?: string; targetRef?: EpsTargetRef }
interface EpsPort { name?: string; port?: number; protocol?: string }
interface EpsSubset { addresses?: EpsAddress[]; notReadyAddresses?: EpsAddress[]; ports?: EpsPort[] }
interface EndpointsObj extends K8sObject { subsets?: EpsSubset[] }

/** 全 subsets 合并（k3s 常规单 subset；多 subset 时计数/端口并集，端口按 name+port 去重） */
function aggSubsets(subsets: EpsSubset[] | undefined) {
  const ready: EpsAddress[] = []
  const notReady: EpsAddress[] = []
  const ports: EpsPort[] = []
  for (const s of subsets ?? []) {
    ready.push(...(s.addresses ?? []))
    notReady.push(...(s.notReadyAddresses ?? []))
    for (const p of s.ports ?? []) {
      if (!ports.some(q => (q.name ?? '') === (p.name ?? '') && q.port === p.port)) ports.push(p)
    }
  }
  return { ready, notReady, ports }
}

const epsPortLabel = (p: EpsPort) =>
  `${p.name ? `${p.name}:` : ''}${p.port ?? '?'}${p.protocol && p.protocol !== 'TCP' ? `/${p.protocol}` : ''}`

/** 单地址行：IP/targetRef 链到对应 Pod；notReady 行用 caution token 语义样式 */
function EpsRow({ cluster, ns, addr, ready }: { cluster: string; ns: string; addr: EpsAddress; ready: boolean }) {
  const t = useT()
  const ref = addr.targetRef
  const to = ref?.kind === 'Pod' && ref.name ? detailRoute(RESOURCE_MAP.Pod, cluster, ref.namespace ?? ns, ref.name) : null
  return (
    <div className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-[13px]">
      {to ? (
        <Link to={to} className="shrink-0 font-mono text-xs hover:underline">{addr.ip ?? '-'}</Link>
      ) : (
        <span className="shrink-0 font-mono text-xs">{addr.ip ?? '-'}</span>
      )}
      {ref?.name && (
        to ? (
          <Link to={to} className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground hover:underline" title={`${ref.kind ?? ''}/${ref.name}`}>
            {ref.kind ? `${ref.kind}/` : ''}{ref.name}
          </Link>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={`${ref.kind ?? ''}/${ref.name}`}>
            {ref.kind ? `${ref.kind}/` : ''}{ref.name}
          </span>
        )
      )}
      <span className="ml-auto flex shrink-0 items-center gap-2">
        {addr.nodeName && (
          <span className="max-w-[10rem] truncate font-mono text-xs text-muted-foreground" title={addr.nodeName}>{addr.nodeName}</span>
        )}
        {!ready && <Badge variant="outline" className={cn('shrink-0', toneChip.caution)}>{t('res:endpointsNotReady')}</Badge>}
      </span>
    </div>
  )
}

/** 计数 + 地址行 + 端口摘要（Service 后端卡 / Endpoints 详情卡共用主体） */
function EndpointsBody({ cluster, ns, ready, notReady, ports }: { cluster: string; ns: string; ready: EpsAddress[]; notReady: EpsAddress[]; ports: EpsPort[] }) {
  const t = useT()
  const total = ready.length + notReady.length
  return (
    <div className="space-y-1">
      {total > 0 ? (
        <div className={cn('text-[13px] tabular-nums', ready.length < total ? toneText.caution : 'text-muted-foreground')}>
          {tf('res:endpointsReadyCount', { r: ready.length, t: total })}
        </div>
      ) : (
        <div className="text-[13px] text-muted-foreground">{t('res:endpointsEmpty')}</div>
      )}
      {ready.map((a, i) => <EpsRow key={`r${i}-${a.ip ?? ''}`} cluster={cluster} ns={ns} addr={a} ready />)}
      {notReady.map((a, i) => <EpsRow key={`n${i}-${a.ip ?? ''}`} cluster={cluster} ns={ns} addr={a} ready={false} />)}
      {ports.length > 0 && (
        <div className="pt-0.5 font-mono text-xs text-muted-foreground">
          {t('res:endpointsPorts')}: {ports.map(epsPortLabel).join(' · ')}
        </div>
      )}
    </div>
  )
}

/** Service 概览「后端端点」卡：读同名同 ns 的 Endpoints。
    诚实原则：请求在途=骨架（不先显 0）；404/就绪 0 → caution 警示；正常不渲染警示。 */
function ServiceEndpointsCard({ cluster, ns, name }: { cluster: string; ns: string; name: string }) {
  const t = useT()
  const q = useQuery({
    queryKey: ['svc-endpoints', cluster, ns, name],
    queryFn: () => get<EndpointsObj>(cluster, `/api/v1/namespaces/${encodeURIComponent(ns)}/endpoints/${encodeURIComponent(name)}`),
    staleTime: 15_000,
    retry: 0,
  })
  const missing = q.error instanceof ApiError && q.error.status === 404
  const { ready, notReady, ports } = aggSubsets(q.data?.subsets)
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('res:endpointsTitle')}</SectionTitle>
        {q.isPending && (
          <div className="mt-1.5 space-y-1">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-4/5" />
          </div>
        )}
        {missing && (
          <div className="mt-1.5">
            <CautionBanner>
              <span className="font-medium">{t('res:endpointsNoReady')}</span> — {t('res:endpointsMissingDesc')}
            </CautionBanner>
          </div>
        )}
        {q.error != null && !missing && (
          <Alert variant="destructive" className="mt-1.5">
            <AlertDescription>{tf('res:loadFailed', { msg: q.error instanceof Error ? q.error.message : String(q.error) })}</AlertDescription>
          </Alert>
        )}
        {q.data && (
          <div className="mt-1.5 space-y-1.5">
            {ready.length === 0 && (
              <CautionBanner>
                <span className="font-medium">{t('res:endpointsNoReady')}</span> — {t('res:endpointsZeroDesc')}
              </CautionBanner>
            )}
            <EndpointsBody cluster={cluster} ns={ns} ready={ready} notReady={notReady} ports={ports} />
            <Link
              to={detailRoute(RESOURCE_MAP.Endpoints, cluster, ns, name)}
              className="inline-flex items-center gap-1 pt-0.5 text-[13px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {t('res:endpointsViewDetail')}
            </Link>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** Endpoints 详情概览：直接渲染对象自带 subsets（不再只有元数据空壳） */
function EndpointsSubsetsCard({ cluster, ns, obj }: { cluster: string; ns: string; obj: Record<string, unknown> }) {
  const t = useT()
  const { ready, notReady, ports } = aggSubsets(obj.subsets as EpsSubset[] | undefined)
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('res:endpointsSubsetsTitle')}</SectionTitle>
        <div className="mt-1.5 space-y-1.5">
          {ready.length === 0 && (
            <CautionBanner>
              <span className="font-medium">{t('res:endpointsNoReady')}</span> — {t('res:endpointsZeroDesc')}
            </CautionBanner>
          )}
          <EndpointsBody cluster={cluster} ns={ns} ready={ready} notReady={notReady} ports={ports} />
        </div>
      </CardContent>
    </Card>
  )
}

// —— Ingress 诚实信号 + 流量入口结构化 ——

/**
 * Ingress 概览顶部警示：class 不在集群 IngressClass 列表 / tls.secretName 在同 ns 不存在。
 * 判据只用 list 成功（isSuccess）的集群数据——加载失败≠不存在，绝不据此造警示。
 */
function IngressHonestyAlerts({ cluster, ns, obj }: { cluster: string; ns: string; obj: Record<string, unknown> }) {
  useT() // 语言切换订阅（文案经模块级 tf 取词，hook 调用本身负责重渲染）
  const spec = (obj.spec ?? {}) as Record<string, unknown>
  const className = typeof spec.ingressClassName === 'string' ? spec.ingressClassName : ''
  const tlsSecrets = [
    ...new Set(
      (Array.isArray(spec.tls) ? (spec.tls as Record<string, unknown>[]) : [])
        .map(x => (typeof x.secretName === 'string' ? x.secretName : ''))
        .filter(Boolean),
    ),
  ]
  // queryKey 与 IngressEditor 一致：详情页与编辑表单共享同一份集群类列表缓存
  const classesQ = useQuery({
    queryKey: ['ing-editor-ingressclasses', cluster],
    queryFn: () => list<K8sObject>(cluster, '/apis/networking.k8s.io/v1/ingressclasses'),
    staleTime: 60_000,
    retry: 1,
  })
  const secretsQ = useQuery({
    queryKey: ['ing-detail-secrets', cluster, ns],
    queryFn: () => list<K8sObject>(cluster, `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets`),
    enabled: tlsSecrets.length > 0,
    staleTime: 30_000,
    retry: 1,
  })
  const alerts: string[] = []
  if (className && classesQ.isSuccess && !(classesQ.data?.items ?? []).some(c => c.metadata.name === className))
    alerts.push(tf('ing:bannerClassMissing', { name: className }))
  if (tlsSecrets.length > 0 && secretsQ.isSuccess) {
    const names = new Set((secretsQ.data?.items ?? []).map(s => s.metadata.name))
    for (const n of tlsSecrets) if (!names.has(n)) alerts.push(tf('ing:bannerSecretMissing', { name: n, ns }))
  }
  if (alerts.length === 0) return null
  return (
    <div className="space-y-1.5">
      {alerts.map(a => <CautionBanner key={a}>{a}</CautionBanner>)}
    </div>
  )
}

/** ResourceQuota 用量结构化卡（P1-7）：hard/used 逐指标「已用/上限+水位条」行直读，
 *  替代概览的截断 JSON 串。CPU/内存/Pod 数走 buildBars——顶栏 chip / NS 列表配额列同源，
 *  三处数字与染色恒等；其余配额项（services、count/jobs…）原样直列，水位可解析才画条
 *  （解析不出给 '-'，不造水位）。hard 取 status.hard 优先（API 展开后的生效值），
 *  spec.hard 兜底（刚创建 status 未回填）。 */
function QuotaUsageCard({ obj }: { obj: Record<string, unknown> }) {
  const t = useT()
  const specHard = (obj.spec as { hard?: Record<string, string> } | undefined)?.hard
  const status = (obj.status ?? {}) as { hard?: Record<string, string>; used?: Record<string, string> }
  const hard = status.hard ?? specHard
  const used = status.used ?? {}
  if (!hard || Object.keys(hard).length === 0) return null
  const rows: { key: string; label: string; used: string; hardText: string; pct: number | null; shown: number | null }[] = []
  const seen = new Set<string>()
  for (const b of buildBars(used, hard)) {
    seen.add(b.quotaKey)
    rows.push({ key: b.quotaKey, label: t(b.i18nKey), used: b.usedText, hardText: b.hardText, pct: b.pct, shown: b.shown })
  }
  for (const k of [...new Set([...Object.keys(hard), ...Object.keys(used)])].sort()) {
    if (seen.has(k)) continue
    seen.add(k)
    const h = parseQty(hard[k])
    const u = parseQty(used[k])
    const pct = h != null && h > 0 && u != null ? Math.round((u / h) * 100) : null
    rows.push({ key: k, label: k, used: used[k] ?? '–', hardText: hard[k] ?? '–', pct, shown: pct == null ? null : Math.min(100, Math.max(0, pct)) })
  }
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('nsq:quotaUsageTitle')}</SectionTitle>
        <table className="mt-1 w-full text-[13px]">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1 pr-3 font-medium">{t('nsq:quotaColMetric')}</th>
              <th className="py-1 pr-3 text-right font-medium">{t('nsq:quotaColUsed')}</th>
              <th className="py-1 pr-3 text-right font-medium">{t('nsq:quotaColHard')}</th>
              <th className="w-44 py-1 font-medium">{t('nsq:quotaColBar')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.key} className="border-t">
                <td className="py-1.5 pr-3 font-mono text-xs" title={r.key}>{r.label}</td>
                <td className="py-1.5 pr-3 text-right font-mono text-xs tabular-nums">{r.used}</td>
                <td className="py-1.5 pr-3 text-right font-mono text-xs tabular-nums text-muted-foreground">{r.hardText}</td>
                <td className="py-1.5">
                  {r.shown == null ? (
                    // used 侧无值（status 未回填/该维度不计用）：不造 0 水位
                    <span className="text-xs text-muted-foreground">–</span>
                  ) : (
                    <span className="flex items-center gap-2">
                      <span className="h-1 max-w-28 flex-1 overflow-hidden rounded-full bg-muted">
                        <span
                          className={cn('block h-full rounded-full', (r.pct ?? 0) > 95 ? 'bg-destructive' : (r.pct ?? 0) > 80 ? 'bg-caution' : 'bg-primary')}
                          style={{ width: `${r.shown}%` }}
                        />
                      </span>
                      <span className="w-10 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground">{r.pct}%</span>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  )
}

interface IngBackend {
  service?: { name?: string; port?: { number?: number; name?: string; namedPort?: string } }
  resource?: unknown
}
interface IngRule {
  host?: string
  http?: { paths?: { path?: string; pathType?: string; backend?: IngBackend }[] }
}

/** Ingress 流量入口结构化表：host / pathType+path / 后端 service:port（链到 Service）；
    defaultBackend 同表兜底行；backend.resource 非 Service 形态诚实标注 + 原文，不硬凑 */
function IngressTrafficCard({ cluster, ns, obj }: { cluster: string; ns: string; obj: Record<string, unknown> }) {
  const t = useT()
  const spec = (obj.spec ?? {}) as Record<string, unknown>
  const rules = (Array.isArray(spec.rules) ? (spec.rules as IngRule[]) : [])
  const tls = (Array.isArray(spec.tls) ? (spec.tls as { hosts?: string[]; secretName?: string }[]) : [])
  const defBackend = spec.defaultBackend as IngBackend | undefined
  if (rules.length === 0 && !defBackend && tls.length === 0) return null
  const backendCell = (b: IngBackend | undefined) => {
    if (b?.service?.name) {
      const port = b.service.port?.number ?? b.service.port?.name ?? b.service.port?.namedPort ?? ''
      return (
        <Link to={detailRoute(RESOURCE_MAP.Service, cluster, ns, b.service.name)} className="font-mono text-xs hover:underline">
          {b.service.name}{port !== '' ? `:${port}` : ''}
        </Link>
      )
    }
    if (b?.resource !== undefined) {
      const raw = JSON.stringify(b.resource)
      return (
        <span className="font-mono text-xs text-muted-foreground" title={raw}>
          {t('ing:backendResource')} {raw.length > 80 ? raw.slice(0, 80) + '…' : raw}
        </span>
      )
    }
    return <span className="text-xs text-muted-foreground">{t('ing:backendNone')}</span>
  }
  const rows = rules.flatMap((r, ri) => {
    const paths = r.http?.paths ?? []
    if (paths.length === 0) return [{ host: r.host, path: undefined, pathType: undefined, backend: undefined, ri }]
    return paths.map(p => ({ host: r.host, path: p.path, pathType: p.pathType, backend: p.backend, ri }))
  })
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('ing:trafficTitle')}</SectionTitle>
        {(rows.length > 0 || defBackend) && (
          <table className="mt-1 w-full text-[13px]">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-1 pr-3 font-medium">{t('ing:colHost')}</th>
                <th className="py-1 pr-3 font-medium">{t('ing:colPath')}</th>
                <th className="py-1 font-medium">{t('ing:colBackend')}</th>
              </tr>
            </thead>
            <tbody>
              {defBackend && (
                <tr className="border-t border-border/50">
                  <td className="py-1 pr-3 text-muted-foreground">{t('ing:defaultRow')}</td>
                  <td className="py-1 pr-3 font-mono text-xs text-muted-foreground">—</td>
                  <td className="py-1">{backendCell(defBackend)}</td>
                </tr>
              )}
              {rows.map((r, i) => (
                <tr key={`${r.ri}-${i}`} className="border-t border-border/50">
                  <td className="max-w-[240px] truncate py-1 pr-3 font-mono text-xs" title={r.host}>
                    {r.host || <span className="text-muted-foreground">{t('ing:hostAny')}</span>}
                  </td>
                  <td className="py-1 pr-3 font-mono text-xs">
                    {r.path ? (
                      <>
                        <span className="text-muted-foreground">{r.pathType ?? '—'}</span> {r.path}
                      </>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="py-1">{backendCell(r.backend)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tls.length > 0 && (
          <div className="mt-2 space-y-1">
            <div className="text-xs text-muted-foreground">{t('ing:tls')}</div>
            {tls.map((x, i) => (
              <div key={i} className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                {x.secretName ? (
                  <Link to={detailRoute(RESOURCE_MAP.Secret, cluster, ns, x.secretName)} className="font-mono text-xs hover:underline">
                    {x.secretName}
                  </Link>
                ) : (
                  <span className="font-mono text-xs text-muted-foreground">{t('ing:tlsNoSecret')}</span>
                )}
                <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={(x.hosts ?? []).join(', ')}>
                  {(x.hosts ?? []).join(', ')}
                </span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// ---- RBAC 权限绑定卡（RBAC 报告 Top3#1/#2/#3）：RB/CRB 双卡、rules 卡、SA 权限摘要 ----
// subjects/roleRef/rules 字段面 types.ts 窄类型不带，按 API 原样就地声明（QuotaDoc 同款口径）。

interface RbacSubjectLite {
  kind?: string
  name?: string
  namespace?: string
}
interface RbacBindingDoc extends YamlDoc {
  subjects?: RbacSubjectLite[]
  roleRef?: { kind?: string; name?: string }
}
interface RbacRoleDoc extends YamlDoc {
  rules?: { apiGroups?: string[]; resources?: string[]; verbs?: string[]; nonResourceURLs?: string[] }[]
}

/** 主体/角色行共用行壳（关联行同一形态：徽章 + 名称 + 可选箭头） */
const RBAC_ROW_CLS = 'flex w-full items-center gap-2 rounded-md border px-3 py-2 text-[13px]'

/**
 * RB/CRB 概览双卡（RBAC Top3#1）：「权限来源」roleRef → Role/ClusterRole 详情链，
 * 「被绑定主体」逐行 kind 徽章 + 名称（SA 可跳 SA 详情；Group/User 无详情路由只显文本）。
 * roleRef.kind=Role 只在 binding 自身 ns 可解析；CRB 行无 ns 上下文，namespaced 目标不硬拼死链。
 */
function RbacBindingCards({ cluster, ns, obj }: { cluster: string; ns: string; obj: RbacBindingDoc }) {
  const t = useT()
  const rr = obj.roleRef
  const roleDef = rr?.kind && Object.hasOwn(RESOURCE_MAP, rr.kind) ? RESOURCE_MAP[rr.kind] : undefined
  const roleResolvable = !!roleDef && (roleDef.scope === 'cluster' || ns !== 'cluster')
  const subjects = obj.subjects ?? []
  return (
    <>
      {rr?.name && (
        <Card>
          <CardContent className="pt-3">
            <SectionTitle>{t('rbac:roleRefTitle')}</SectionTitle>
            <div className={cn(RBAC_ROW_CLS, 'transition-colors', roleResolvable && 'hover:bg-accent/50')}>
              <Badge variant="outline" className="shrink-0 font-mono text-[11px]">{rr.kind ?? '?'}</Badge>
              {roleResolvable ? (
                <Link
                  to={detailRoute(roleDef, cluster, roleDef.scope === 'cluster' ? 'cluster' : ns, rr.name)}
                  className="min-w-0 flex-1 truncate rounded font-mono hover:underline"
                  title={`${rr.kind}/${rr.name}`}
                >
                  {rr.name}
                </Link>
              ) : (
                <span className="min-w-0 flex-1 truncate font-mono" title={`${rr.kind ?? '?'}/${rr.name}`}>{rr.name}</span>
              )}
              {roleResolvable && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
            </div>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardContent className="pt-3">
          <SectionTitle>{t('rbac:subjectsTitle')}</SectionTitle>
          {subjects.length === 0 ? (
            <div className="text-[13px] text-muted-foreground">{t('rbac:subjectsNone')}</div>
          ) : (
            <div className="space-y-1">
              {subjects.map((s, i) => {
                // SA subject 生效 ns：CRB 必填 namespace；同 ns RB 可省略（= 绑定自身 ns，kubectl 同款口径）
                const saNs =
                  s.kind === 'ServiceAccount' && s.name ? (s.namespace ?? (ns !== 'cluster' ? ns : '')) : ''
                const linkable = saNs !== '' && RESOURCE_MAP.ServiceAccount !== undefined
                return (
                  <div key={`${s.kind ?? '?'}/${s.name ?? '?'}/${s.namespace ?? ''}#${i}`} className={RBAC_ROW_CLS}>
                    <Badge variant="outline" className="shrink-0 font-mono text-[11px]">{s.kind ?? '?'}</Badge>
                    {linkable ? (
                      <Link
                        to={detailRoute(RESOURCE_MAP.ServiceAccount, cluster, saNs, s.name!)}
                        className="min-w-0 shrink truncate rounded font-mono hover:underline"
                        title={`ServiceAccount/${saNs}/${s.name}`}
                      >
                        {s.name}
                      </Link>
                    ) : (
                      <span className="min-w-0 shrink truncate font-mono" title={s.name ?? ''}>{s.name ?? '?'}</span>
                    )}
                    {s.namespace && (
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={`namespace: ${s.namespace}`}>
                        {s.namespace}
                      </span>
                    )}
                    {linkable && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </>
  )
}

/**
 * Role/ClusterRole 授权规则卡（RBAC Top3#2）：apiGroups/resources/verbs/nonResourceURLs
 * 四行 chips 直读，替代「rules 只活在 YAML 页签」。apiGroups ""（核心组）显示 core，
 * 与 kubectl auth can-i 口语一致；字段名不翻译（与 YAML 对照同名）。
 */
function RbacRulesCard({ obj }: { obj: RbacRoleDoc }) {
  const t = useT()
  const rules = obj.rules ?? []
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{tf('rbac:rulesCountTitle', { n: rules.length })}</SectionTitle>
        {rules.length === 0 ? (
          <div className="text-[13px] text-muted-foreground">{t('rbac:noRules')}</div>
        ) : (
          <div className="space-y-1">
            {rules.map((r, i) => (
              <div key={i} className="space-y-1 rounded-md border px-3 py-2">
                <RuleChips label="apiGroups" vals={r.apiGroups?.map(g => (g === '' ? 'core' : g))} />
                <RuleChips label="resources" vals={r.resources} />
                <RuleChips label="verbs" vals={r.verbs} strong />
                {!!r.nonResourceURLs?.length && <RuleChips label="nonResourceURLs" vals={r.nonResourceURLs} />}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** 单规则维度一行 chips：字段名 mono 左标；verbs 强调底（权限动词是首要扫读项） */
function RuleChips({ label, vals, strong }: { label: string; vals?: string[]; strong?: boolean }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1 text-[13px]">
      <span className="w-32 shrink-0 font-mono text-xs text-muted-foreground">{label}</span>
      {(vals?.length ?? 0) === 0 ? (
        <span className="text-xs text-muted-foreground">-</span>
      ) : (
        vals!.map(v => (
          <Badge
            key={v}
            variant={strong ? 'secondary' : 'outline'}
            className={cn('h-4 max-w-full truncate px-1.5 py-0 font-mono text-[11px] font-normal', strong && 'font-medium')}
          >
            {v}
          </Badge>
        ))
      )}
    </div>
  )
}

/**
 * SA 权限摘要卡（RBAC Top3#3）：直绑 RB（同 ns）+ CRB（subjects 指向本 SA）→ roleRef
 * 反查规则数。消费者卡/NS 清点同款「到手一个渲一个」：独立查询独立渲染，骨架=未到手、
 * '-'=roleRef 反查失败（不造假全览/0）；两侧 LIST 确证成功且 0 绑定才给诚实「无显式授权」
 * 基线（非通用假空态）。subject 匹配口径对齐 kubectl auth can-i：CRB 的 subject.namespace
 * 必填须等本 ns；同 ns RB 可省略（= 绑定 ns）。
 */
interface SaBindingRow {
  bindingKind: 'RoleBinding' | 'ClusterRoleBinding'
  bindingName: string
  bindingNs: string
  roleKind: string
  roleName: string
}
function SaPermsCard({ cluster, ns, name }: { cluster: string; ns: string; name: string }) {
  const t = useT()
  const rbQ = useQuery({
    queryKey: ['sa-perms-rb', cluster, ns],
    enabled: ns !== 'cluster',
    staleTime: 15_000,
    retry: 0,
    queryFn: async () =>
      (await list<RbacBindingDoc>(cluster, `/apis/rbac.authorization.k8s.io/v1/namespaces/${encodeURIComponent(ns)}/rolebindings`)).items,
  })
  const crbQ = useQuery({
    queryKey: ['sa-perms-crb', cluster],
    staleTime: 15_000,
    retry: 0,
    queryFn: async () => (await list<RbacBindingDoc>(cluster, '/apis/rbac.authorization.k8s.io/v1/clusterrolebindings')).items,
  })
  const rows = useMemo<SaBindingRow[]>(() => {
    const out: SaBindingRow[] = []
    for (const b of rbQ.data ?? []) {
      if (b.roleRef?.name && (b.subjects ?? []).some(s => s.kind === 'ServiceAccount' && s.name === name && (s.namespace ?? ns) === ns))
        out.push({ bindingKind: 'RoleBinding', bindingName: b.metadata.name, bindingNs: ns, roleKind: b.roleRef.kind ?? '', roleName: b.roleRef.name })
    }
    for (const b of crbQ.data ?? []) {
      if (b.roleRef?.name && (b.subjects ?? []).some(s => s.kind === 'ServiceAccount' && s.name === name && s.namespace === ns))
        out.push({ bindingKind: 'ClusterRoleBinding', bindingName: b.metadata.name, bindingNs: 'cluster', roleKind: b.roleRef.kind ?? '', roleName: b.roleRef.name })
    }
    return out
  }, [rbQ.data, crbQ.data, name, ns])
  // 角色反查按行挂 useQueries（NS 清点同款）：每条绑定独立成功/失败独立渲染
  const roleQs = useQueries({
    queries: rows.map(r => {
      const def = Object.hasOwn(RESOURCE_MAP, r.roleKind) ? RESOURCE_MAP[r.roleKind] : undefined
      const roleNs = def?.scope === 'cluster' ? 'cluster' : r.bindingNs
      return {
        queryKey: ['rbac-role-rules', cluster, r.roleKind, roleNs, r.roleName],
        enabled: def !== undefined,
        staleTime: 30_000,
        retry: 0,
        queryFn: () => get<K8sObject & { rules?: unknown[] }>(cluster, itemPath(def!, roleNs, r.roleName)),
      }
    }),
  })
  const listsLoading = rbQ.isPending || crbQ.isPending
  const rbFailed = rbQ.isError ? tf('rbac:listFailed', { kind: 'RoleBindings', msg: rbQ.error?.message ?? t('res:unknownError') }) : null
  const crbFailed = crbQ.isError ? tf('rbac:listFailed', { kind: 'ClusterRoleBindings', msg: crbQ.error?.message ?? t('res:unknownError') }) : null
  return (
    <Card>
      <CardContent className="pt-3">
        <SectionTitle>{t('rbac:saPermsTitle')}</SectionTitle>
        {(rbFailed || crbFailed) && (
          // 取不全 ≠ 没有：报错条明示缺哪侧，绝不塌成「无显式授权」
          <Alert variant="destructive" className="mb-2">
            <AlertDescription>{[rbFailed, crbFailed].filter(Boolean).join(' · ')}</AlertDescription>
          </Alert>
        )}
        {rows.length > 0 ? (
          <>
            <div className="mb-2 text-[13px] text-muted-foreground">{tf('rbac:saBindingsCount', { n: rows.length })}</div>
            <div className="space-y-1">
              {rows.map((r, i) => {
                // F40-F3:渲染侧与 :2098 查询侧同一 hasOwn 判定——只收口一半会让原型成员
                // kind 行查询判未知(恒 pending)+渲染判已知(rDef 真值)→ 永久骨架+假链接
                const bDef = Object.hasOwn(RESOURCE_MAP, r.bindingKind) ? RESOURCE_MAP[r.bindingKind] : undefined
                const rDef = Object.hasOwn(RESOURCE_MAP, r.roleKind) ? RESOURCE_MAP[r.roleKind] : undefined
                const roleNs = rDef?.scope === 'cluster' ? 'cluster' : r.bindingNs
                const rq = roleQs[i]
                return (
                  <div key={`${r.bindingKind}/${r.bindingName}`} className={RBAC_ROW_CLS}>
                    <Badge variant="outline" className="shrink-0 font-mono text-[11px]">{r.bindingKind}</Badge>
                    {bDef && (
                      <Link
                        to={detailRoute(bDef, cluster, r.bindingKind === 'ClusterRoleBinding' ? 'cluster' : r.bindingNs, r.bindingName)}
                        className="min-w-0 shrink truncate rounded font-mono hover:underline"
                        title={`${r.bindingKind}/${r.bindingName}`}
                      >
                        {r.bindingName}
                      </Link>
                    )}
                    <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                    {rDef ? (
                      <Link
                        to={detailRoute(rDef, cluster, roleNs, r.roleName)}
                        className="min-w-0 shrink truncate rounded font-mono hover:underline"
                        title={`${r.roleKind}/${r.roleName}`}
                      >
                        {r.roleName}
                      </Link>
                    ) : (
                      <span className="min-w-0 shrink truncate font-mono text-muted-foreground" title={`${r.roleKind}/${r.roleName}`}>
                        {r.roleKind ? `${r.roleKind}/${r.roleName}` : r.roleName}
                      </span>
                    )}
                    <span className="ml-auto shrink-0">
                      {rq.isPending && rDef ? (
                        <Skeleton className="h-3 w-12 rounded-sm" aria-label={t('sys:loading')} />
                      ) : rq.isSuccess ? (
                        <span className="font-mono text-xs tabular-nums text-muted-foreground" title={tf('rbac:rulesOf', { n: rq.data.rules?.length ?? 0 })}>
                          {tf('rbac:rulesOf', { n: rq.data.rules?.length ?? 0 })}
                        </span>
                      ) : (
                        // 反查失败/未知角色 kind：'-'（不造 0，NS 清点同款口径）
                        <span className="text-xs text-muted-foreground" title={t('rbac:roleLookupFailed')}>-</span>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          </>
        ) : listsLoading && rbFailed === null && crbFailed === null ? (
          <div className="space-y-1.5" aria-busy="true">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-4/5" />
          </div>
        ) : rbQ.isSuccess && crbQ.isSuccess ? (
          // 双侧 LIST 确证 0 绑定：真口径（kubectl auth can-i 同为隐式基线）
          <div className="text-[13px] text-muted-foreground">{t('rbac:saNoGrants')}</div>
        ) : null}
      </CardContent>
    </Card>
  )
}

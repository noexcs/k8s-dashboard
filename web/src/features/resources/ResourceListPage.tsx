// 通用资源列表页：/c/:cluster/r/:kind(/:ns)
// 任意注册表 kind：watch 实时 + 名称过滤 + 行点击进详情。
import { useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { AlertTriangle, Copy, FileSearch, FileText, HardDriveUpload, Loader2, Lock, PackageOpen, Plus, RotateCcw, ScrollText, Search, SearchX, Trash2, X } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { deleteObject, list, podsPath } from '@/api/client'
import { usePermissions, deniedReason, type PermissionCheck } from '@/hooks/usePermissions'
import { useNodeMetrics } from '@/hooks/useMetrics'
import { useWatch } from '@/hooks/useWatch'
import { tf, useT } from '@/i18n'
import { askAi } from '@/features/ai/askBus'
import type { K8sObject, PersistentVolumeClaim } from '@/api/types'
import { cn } from '@/lib/utils'
import { AnyResourceDef, colsFor, detailRoute, itemPath, listPath, listRoute, RESOURCE_MAP } from '@/resources/registry'
import { useCrds } from '@/resources/crds'
import { findWorkloadPods, RESTARTABLE, restartWorkloadRollout, ROLLOUT_RESTARTABLE } from './WorkloadActions'
import { GatedButton } from '@/components/GatedButton'
import { Button } from '@/components/ui/button'
import { NodeUsageContext, type NodeUsageState } from '@/components/UsageCell'
import { NsStatsContext, useNsStats } from '@/components/NsStatsCell'
import { SaBindingsContext, useSaBindings } from '@/components/SaBindingsCell'
import { CreateResourceDialog, stripForClone, useDefMap } from './CreateResourceDialog'
import { WorkloadLogsDialog } from './WorkloadLogsDialog'
import { KeyValueEditor } from './KeyValueEditor'
import { PvcExpandButton } from './PvcExpandButton'
import { rowOpsCol, type RowOp } from '@/components/RowOps'
import { BUILTIN_TEMPLATES } from './kindTemplates'
import { ExportButton } from './ExportButton'
import { NetworkPolicyEditor } from './NetworkPolicyEditor'
import { IngressEditor } from './IngressEditor'
import { HpaEditor } from './HpaEditor'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { useFlash } from '@/lib/useFlash'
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
import { Input } from '@/components/ui/input'
import { NamespaceFilter } from '@/components/NamespaceFilter'
import { ResourceDataTable } from '@/components/ResourceDataTable'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'

export function ResourceListPage() {
  const { cluster, kind, ns } = useParams()
  const t = useT()
  // 深链刷新时 CRD 发现可能未完成：def 优先取 RESOURCE_MAP，其次直接取发现数据
  //（map 写入在 effect 里、晚于 render，不能只依赖 map）；发现未落定给占位。
  const { defs, isFetched, partial } = useCrds(cluster)
  // F31-P3:kind 段是 URL 原文——'constructor' 命中原型拿到 Object(truthy)会跳过
  // 「未知类型」出口并打 GET /api/undefined/undefined 假请求;hasOwn 后落 defs.find 正常路径
  const def = kind ? (Object.hasOwn(RESOURCE_MAP, kind) ? RESOURCE_MAP[kind] : undefined) ?? defs.find(d => d.kind === kind) : undefined
  // 搜索 ?q=（形态=逐字符写 URL 一律 replace，不污染前进后退历史；刷新/分享首屏按 URL 回填）。
  // 输入框值走本地 state：URL 派生值做受控值时，快速键入的 replace 导航回环会抢跑丢字符
  // （实拍 q=cash 吞 r）。lastQ 记录“我方最后一次写入”：URL 变化不是我方造成的（前进后退/
  // 重定向）才回填进输入框。300ms 防抖再写 URL——连打只落最终值，导航不插队。
  const [sp, setSp] = useSearchParams()
  const [filter, setFilterState] = useState(() => sp.get('q') ?? '')
  const lastQ = useRef(sp.get('q') ?? '')
  useEffect(() => {
    const q = sp.get('q') ?? ''
    if (q === lastQ.current) return
    lastQ.current = q
    setFilterState(q)
  }, [sp])
  useEffect(() => {
    const q = sp.get('q') ?? ''
    if (filter === q) return
    const id = setTimeout(() => setSp(s => { if (filter) s.set('q', filter); else s.delete('q'); return s }, { replace: true }), 300)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter])
  const setFilter = (v: string) => {
    lastQ.current = v
    setFilterState(v)
    // 清空即时洗 URL：清词是明确意图，不该吃 300ms 防抖——窗口内刷新旧词复活
    // （X 钮清了、?q= 还挂在地址栏）。delete 只动 q，其余 query 参数原样保留
    if (v === '') setSp(s => { s.delete('q'); return s }, { replace: true })
  }

  if (!def) {
    return isFetched ? (
      // F21-P3:发现 partial 时「解析不到」≠「不存在该类型」——单组读取失败的
      // 窗口里谎称 unknown 会把合法 CRD 说死(与侧栏 crdsPartial 同口径)
      partial ? (
        <div className="text-sm text-muted-foreground">{tf('res:kindUnresolvedPartial', { kind: kind ?? '' })}</div>
      ) : (
      <div className="text-sm text-muted-foreground">{tf('res:unknownKind', { kind: kind ?? '' })}</div>
      )
    ) : (
      <div className="space-y-3">
        <div className="text-sm text-muted-foreground">{t('res:discoveringCrds')}</div>
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    )
  }
  // 专用列表 kind（Pod/Event）：/r/Kind(/Ns) 深链一律跳专用列表路由（此前带 ns 时 watch 被禁用，永久 Skeleton）
  if (def.dedicated) {
    return <Navigate to={ns ? `/c/${encodeURIComponent(cluster ?? '')}/ns/${encodeURIComponent(ns)}/${def.dedicated}` : `/c/${encodeURIComponent(cluster ?? '')}/${def.dedicated}`} replace />
  }

  return <ListBody def={def} cluster={cluster!} ns={ns} filter={filter} setFilter={setFilter} />
}

/** SC 行只取扩容相关字段（与 PvcExpandButton 的 StorageClassLike 同一事实来源） */
type StorageClassRow = K8sObject & { allowVolumeExpansion?: boolean }

function ListBody({
  def,
  cluster,
  ns,
  filter,
  setFilter,
}: {
  def: AnyResourceDef
  cluster: string
  ns: string | undefined
  filter: string
  setFilter: (v: string) => void
}) {
  const navigate = useNavigate()
  const path = listPath(def, ns)
  const t = useT()
  // ns 单一来源=路由参数：选择器只负责 navigate 到带 ns 的列表路由，页面不再存第二份 ns
  const [nsPickerOpen, setNsPickerOpen] = useState(false)
  // 失效深链落地提示（App.tsx 通配符重定向时拼 ?lost=1），关闭即去参
  const [searchParams, setSearchParams] = useSearchParams()
  const lost = searchParams.get('lost') === '1'
  const dismissLost = () => {
    const next = new URLSearchParams(searchParams)
    next.delete('lost')
    setSearchParams(next, { replace: true })
  }
  // 分页单一来源=URL ?p=（1 基，第 1 页不带参）：刷新/分享直达该页；写入一律 replace。
  // 越界（?p=999 只有 3 页）由 ResourceDataTable 钳位到末页后回传修正值，同一个 replace 修 URL
  const pParam = Number.parseInt(searchParams.get('p') ?? '', 10)
  const urlPage = Number.isFinite(pParam) && pParam > 1 ? pParam : 1
  const setPage = (page: number) => {
    const want = page > 1 ? String(page) : null
    if ((searchParams.get('p') ?? null) === want) return
    setSearchParams(s => { if (want === null) s.delete('p'); else s.set('p', want); return s }, { replace: true })
  }
  // 非法页码（?p=abc / p=0 / p=-2）：渲染走第 1 页，URL 同帧 replace 洗掉脏参
  useEffect(() => {
    if (searchParams.has('p') && urlPage === 1) setPage(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])
  // 搜索词变化（挂载后的交互输入）回第 1 页：新命中集沿用旧页码多半越界/错位；
  // 首挂载不动——深链 ?q=…&p=3 必须落在第 3 页
  const filterRef = useRef(filter)
  useEffect(() => {
    if (filterRef.current === filter) return
    filterRef.current = filter
    setPage(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter])
  // RBAC：无 list 权限 → 无权限空态，并停掉 watch 重试循环（SSR 与 403 双重判定）
  const checks = useMemo<PermissionCheck[]>(
    () => [
      {
        verb: 'list',
        group: def.group,
        version: def.version,
        resource: def.resource,
        namespace: def.scope === 'namespaced' ? ns : undefined,
      },
      {
        verb: 'create',
        group: def.group,
        version: def.version,
        resource: def.resource,
        namespace: def.scope === 'namespaced' ? ns : undefined,
      },
      {
        verb: 'delete',
        group: def.group,
        version: def.version,
        resource: def.resource,
        namespace: def.scope === 'namespaced' ? ns : undefined,
      },
      {
        verb: 'update',
        group: def.group,
        version: def.version,
        resource: def.resource,
        namespace: def.scope === 'namespaced' ? ns : undefined,
      },
      {
        // 批量滚动重启=restartedAt 注解 → RBAC 真相是 patch 本体
        verb: 'patch',
        group: def.group,
        version: def.version,
        resource: def.resource,
        namespace: def.scope === 'namespaced' ? ns : undefined,
      },
      {
        // ReplicaSet 只能删 pod 重启：门跟实际动作走
        verb: 'delete',
        group: '',
        version: 'v1',
        resource: 'pods',
        namespace: def.scope === 'namespaced' ? ns : undefined,
      },
      // 行操作聚合日志门控（仅 Job 首批）：pods/log get，与详情页 useAggLogsGate 同口径
      ...(def.kind === 'Job'
        ? [{ verb: 'get', group: '', version: 'v1', resource: 'pods/log', namespace: def.scope === 'namespaced' ? ns : undefined }]
        : []),
    ],
    [def, ns],
  )
  const { can } = usePermissions(cluster, checks)
  const canList = can(checks[0])
  const canCreate = can(checks[1])
  const canDelete = can(checks[2])
  // 行级「编辑键值」（PUT）的门：与详情页 KeyValueEditor 的 update 权限同一 SSAR 口径
  const canUpdate = can(checks[3])
  // F5-P3:PVC 扩容实写是 PATCH——门必须问 patch。只授 patch 的角色曾按钮灰置
  // 并点名 update(实际能扩);只授 update 的放行后吃 403。checks[4] 即批量重启的 patch 门
  const canPatch = can(checks[4])
  // 批量重启：仅 RESTARTABLE kind；门随实际动作（rollout 注解=patch 本体；RS=delete pods）
  const canBulkRestart =
    Object.hasOwn(RESTARTABLE, def.kind) && (ROLLOUT_RESTARTABLE[def.kind] ? can(checks[4]) : can(checks[5]))
  // 行级聚合日志入口（Job 首批）：checks[6] 只在 kind=Job 时存在（见上方条件 spread）
  const canRowLogs = def.kind === 'Job' && can(checks[6])
  // Node 列表:注入 metrics-server 用量(registry 列经 NodeUsageContext 读取)。
  // 拉取失败(404/503/超时)→ map 置空(服务断了不留旧数), '-' 徽章 title 带原因;
  // react-query 的 error 态只被成功重置:说明条出现一次不反复弹, 下个轮询成功即隐。
  const isNode = def.kind === 'Node'
  const nodeMetrics = useNodeMetrics(cluster, isNode && canList)
  const nodeUsage = useMemo<NodeUsageState | null>(
    () =>
      isNode
        ? {
            map: new Map((nodeMetrics.isError ? [] : nodeMetrics.data ?? []).map(m => [m.metadata.name, m])),
            unavailable: nodeMetrics.isError ? t('sys:metricsUnavailable') : undefined,
          }
        : null,
    [isNode, nodeMetrics.isError, nodeMetrics.data, t],
  )
  // NS 列表「Pod 数/配额水位」两列（T2）：页级 LIST pods + resourcequotas 各一次，
  // registry 列组件经 NsStatsContext 读取（NodeUsageContext 同款通道）；失败 → 列 '-'
  const isNs = def.kind === 'Namespace'
  const nsStats = useNsStats(cluster, isNs)
  // SA 列表「绑定」列（P2-1）：页级 LIST RB（全 ns）+ CRB 各一次，经 SaBindingsContext
  // 读取（同款通道）；失败 → 列 '-'，口径与 SA 详情权限摘要卡同源
  const isSa = def.kind === 'ServiceAccount'
  const saBindings = useSaBindings(cluster, isSa)
  // PVC 行「扩容」项的前提事实：全量 StorageClass 的 allowVolumeExpansion。
  // 与详情页扩容按钮读的是同一事实，只是整页一次 LIST 摊薄；非 PVC 页不发这个请求。
  const queryClient = useQueryClient()
  const { data: scList } = useQuery({
    queryKey: ['storageclasses', cluster],
    queryFn: () => list<StorageClassRow>(cluster, '/apis/storage.k8s.io/v1/storageclasses'),
    enabled: def.kind === 'PersistentVolumeClaim',
    staleTime: 60_000,
  })
  const expandableScs = useMemo(
    () => new Set((scList?.items ?? []).filter(s => s.allowVolumeExpansion === true).map(s => s.metadata.name)),
    [scList],
  )
  // 把事实灌进 PvcExpandButton 自己的单 SC useQuery 缓存：宿主挂载瞬间数据就位，
  // 否则预填时按钮正处于「检查 SC」禁用态，程序化触发会被吞（用户要再点第二次才出对话框）
  useEffect(() => {
    for (const sc of scList?.items ?? []) queryClient.setQueryData(['storageclass', cluster, sc.metadata.name], sc)
  }, [scList, cluster, queryClient])
  // 导出用：列筛选后的行对象由表格在渲染期写入（列筛选状态在 ResourceDataTable 内部，
  // 用 ref 而非 state 回传，避免「新数组 → setState → 新数组」渲染死循环）
  const filteredRowsRef = useRef<K8sObject[] | null>(null)
  // 高#1：批量删除/重启/导出的执行集在点击时刻从这里现取（= footer「已选」同一个
  // filteredSelected model）——勾选后切换列筛选，隐藏勾选绝不进执行集；
  // selected state 只做工具条展示计数
  const selectedRowsRef = useRef<K8sObject[] | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  // 行操作（T3 首批）的页级对话框宿主：菜单 Content 收起即卸载子树，状态必须活在菜单外
  // （同详情页「更多」菜单口径）——行级删除确认 / 行级聚合日志 / 克隆预填文本
  const [rowDel, setRowDel] = useState<K8sObject | null>(null)
  const [rowDeleting, setRowDeleting] = useState(false)
  const [rowLogs, setRowLogs] = useState<K8sObject | null>(null)
  // 克隆预填文本 + 源对象（标题「克隆自 kind/名」用）：同一动作设置、同一动作清空，合并一个 state 防错配
  const [clone, setClone] = useState<{ text: string; kind: string; name: string } | null>(null)
  // 行级「编辑键值」（ConfigMap/Secret）与「扩容」（PVC）的页级宿主：KeyValueEditor /
  // PvcExpandButton 是详情页「自带触发按钮、点开对话框」形态的原语，列表侧不复制对话框
  // 也不新增组件——渲染进隐藏层，菜单选中后程序化触发。对话框本体走 Portal 渲染，不受
  // hidden 影响；n 随每次选中自增，重复选同一行也能重新触发。
  const [kvEdit, setKvEdit] = useState<{ o: K8sObject; n: number } | null>(null)
  const kvHostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (kvEdit) kvHostRef.current?.querySelector('button')?.click()
  }, [kvEdit])
  const [expandPvc, setExpandPvc] = useState<{ o: K8sObject; n: number } | null>(null)
  const expandHostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (expandPvc) expandHostRef.current?.querySelector('button')?.click()
  }, [expandPvc])
  const defMap = useDefMap(cluster)
  // 注：enabled 只能用 SSR 结果门控（canList）；error 兜底的 forbidden 在 useWatch 之后才能算出
  const { items, lastSync, reconnecting, error, forbidden: watchForbidden } = useWatch<K8sObject>({
    cluster,
    path,
    enabled: !def.dedicated && canList,
  })
  // 403 信号直接用 useWatch 的权威判定（status===403）；旧的正则匹配文案在代理层
  // 改写错误体时会漏判，把权限拒绝渲染成「暂无资源」假空态
  const forbidden = !canList || watchForbidden
  // 行级「操作」列（报告 T3 首批 Deployments/Jobs → 报告⑥ 存储/配置域铺开）：kind →
  // 操作项集合+RBAC 门+危险级的声明式声明，渲染形态由 RowOps 基元统一。既有能力一律链
  // 过去不新建：详情=行点击同款路由；聚合日志=WorkloadLogsDialog 原语；编辑键值=
  // KeyValueEditor 隐藏宿主；扩容=PvcExpandButton 隐藏宿主（SC 预检/只增校验都在其内）；
  // 克隆=CreateResourceDialog+stripForClone；删除=页级确认框（deleteObject+toast，文案同
  // 详情页）。扩缩容/重启沿用详情页既有实现（HPA 托管判定在那些对话框内），行内不重复造。
  const rowOpsFor = useMemo<((o: K8sObject) => RowOp[]) | null>(() => {
    if (
      def.kind !== 'Deployment' && def.kind !== 'Job' &&
      def.kind !== 'ConfigMap' && def.kind !== 'Secret' &&
      def.kind !== 'PersistentVolumeClaim' && def.kind !== 'PersistentVolume' &&
      def.kind !== 'StorageClass' && def.kind !== 'ServiceAccount' &&
      def.kind !== 'Namespace' &&
      def.kind !== 'StatefulSet' && def.kind !== 'DaemonSet' &&
      def.kind !== 'CronJob' && def.kind !== 'Service' && def.kind !== 'Ingress'
    ) return null
    const detailOp = (o: K8sObject): RowOp => ({
      key: 'detail',
      label: t('res:menuDetail'),
      icon: <FileSearch className="size-3.5" />,
      onSelect: () =>
        navigate(detailRoute(def, cluster, def.scope === 'cluster' ? 'cluster' : (o.metadata.namespace ?? ns ?? ''), o.metadata.name)),
    })
    const deleteOp = (o: K8sObject): RowOp => ({
      key: 'delete',
      label: t('res:delete'),
      icon: <Trash2 className="size-3.5" />,
      danger: true,
      allowed: canDelete,
      reason: deniedReason(checks[2]),
      onSelect: () => setRowDel(o),
    })
    const cloneOp = (o: K8sObject): RowOp => ({
      key: 'clone',
      label: t('res:clone'),
      icon: <Copy className="size-3.5" />,
      allowed: canCreate,
      reason: deniedReason(checks[1]),
      onSelect: () => {
        // LIST 行对象不带 kind（TypeMeta 只在列表级）；stripForClone 的 Job 特异消毒
        // （剥 controller-uid/job-name 系统标签与 selector）按 kind 分支——补上列表
        // def 的 kind（就是真相）才能走对分支，否则克隆预填残留计数标签
        const kind = o.kind || def.kind
        setClone({ text: stripForClone({ ...(o as unknown as Record<string, unknown>), kind }), kind, name: o.metadata.name })
        setCreateOpen(true)
      },
    })
    // STS/DS/CronJob/Service/Ingress（审计⑩ RowOps 补齐）：与 Deployment/PV/SC 同式
    // 「详情 + 删除」；确认框沿用页级 res:deleteTitle/deleteDesc 的 {kind} 插值既有文案
    if (
      def.kind === 'Deployment' || def.kind === 'StatefulSet' || def.kind === 'DaemonSet' ||
      def.kind === 'CronJob' || def.kind === 'Service' || def.kind === 'Ingress'
    )
      return o => [detailOp(o), deleteOp(o)]
    // NS 行操作（T2/P1-6）：详情 + 删除（danger，接页级 NS 特化确认框）。克隆对命名空间
    // 无运维语义（同名 YAML 再 Apply 必 409），与详情页「更多」菜单的摘除同步不给
    if (def.kind === 'Namespace') return o => [detailOp(o), deleteOp(o)]
    if (def.kind === 'Job') {
      return o => [
        detailOp(o),
        { key: 'logs', label: t('res:aggLogs'), icon: <ScrollText className="size-3.5" />, allowed: canRowLogs, reason: deniedReason(checks[6]), onSelect: () => setRowLogs(o) },
        cloneOp(o),
        deleteOp(o),
      ]
    }
    if (def.kind === 'ConfigMap' || def.kind === 'Secret') {
      // immutable 的对象 API 层拒 update（要先删重建）：编辑项与详情页的禁用按钮同样灰置，
      // 不把用户领去撞 422
      const kvOp = (o: K8sObject): RowOp => ({
        key: 'kv',
        label: t('kv:edit'),
        icon: def.kind === 'Secret' ? <Lock className="size-3.5" /> : <FileText className="size-3.5" />,
        allowed: canUpdate && !('immutable' in o && o.immutable === true),
        onSelect: () => setKvEdit(p => ({ o, n: (p?.n ?? 0) + 1 })),
      })
      return o => [detailOp(o), kvOp(o), cloneOp(o), deleteOp(o)]
    }
    if (def.kind === 'ServiceAccount') return o => [detailOp(o), cloneOp(o), deleteOp(o)]
    if (def.kind === 'PersistentVolume' || def.kind === 'StorageClass') return o => [detailOp(o), deleteOp(o)]
    // PVC：「扩容」项沿用 PvcExpandButton 的 visible 判定（Bound + 绑定 SC）；
    // allowVolumeExpansion 真相来自页级 SC 列表——已知不可扩容不出该项；真相未到
    // （SC 列表加载中或读取失败/无权限）项灰置，不假装可操作
    const scKnown = scList !== undefined
    return o => {
      const pvc = o as unknown as PersistentVolumeClaim
      const sc = pvc.spec?.storageClassName ?? ''
      if (pvc.status?.phase !== 'Bound' || sc === '') return [detailOp(o), deleteOp(o)]
      const expandable = expandableScs.has(sc)
      const ops: RowOp[] = [detailOp(o)]
      if (expandable || !scKnown) {
        ops.push({
          key: 'expand',
          label: t('pvc:expand'),
          icon: <HardDriveUpload className="size-3.5" />,
          allowed: canUpdate && expandable,
          // 灰置原因只点名 RBAC 那一条：SC 不支持扩容的灰置另有事实解释（详情页按钮内），
          // 这里没有权限才是「无 X 的 Y 权限」
          reason: canUpdate ? undefined : deniedReason(checks[3]),
          onSelect: () => setExpandPvc(p => ({ o, n: (p?.n ?? 0) + 1 })),
        })
      }
      ops.push(deleteOp(o))
      return ops
    }
    // t/navigate 稳定（全局字典/路由单例），不入 deps——同 PodsListPage cols 口径
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [def, cluster, ns, canDelete, canCreate, canUpdate, canRowLogs, expandableScs, scList])
  // 必须 memo：colsFor 对无 d.columns 的 CRD 每次返回新数组，identity 抖动会连坐
  // ResourceDataTable 的 defs 每帧重建（rowsSig 保护全旁落）
  const cols = useMemo(
    () => (rowOpsFor ? [...colsFor(def), rowOpsCol<K8sObject>(rowOpsFor)] : colsFor(def)),
    [def, rowOpsFor],
  )
  // 首载：还没成功同步过且无数据（含首帧失败退避期）→ Skeleton，避免闪空表格/假「暂无资源」
  const loading = !forbidden && error == null && items.length === 0 && lastSync == null

  const visible = items.filter(i => !filter || i.metadata.name.toLowerCase().includes(filter.toLowerCase()))
  // 表头计数：列筛选生效后的行数（ResourceDataTable 回传），未生效前显示 visible 数。
  // 表格被空态替换后不再回传，旧值会停在最后一帧 → visible 归零时按 0 显示，
  // 否则「12」配「暂无资源」自相矛盾
  const [filteredCount, setFilteredCount] = useState<number | null>(null)
  const shownCount = visible.length === 0 ? 0 : (filteredCount ?? visible.length)
  // watch 增删行让计数跳变时闪一下，标明这是实时数据而非静态快照
  const { flash: countFlash, onEnd: countFlashEnd } = useFlash(shownCount)
  // 批量删除（参考 CLI）：行选择 → 工具条；串行删除 + 进度（k8s 无批量端点）。
  // 打开确认框时快照目标：删除过程中 watch 摘除行会清空 selected，进度/文案不能跟着缩。
  const [selected, setSelected] = useState<K8sObject[]>([])
  const [bulkTargets, setBulkTargets] = useState<K8sObject[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkDone, setBulkDone] = useState(0)
  const objPathOf = (o: K8sObject) =>
    `${listPath(def, o.metadata.namespace ?? (def.scope === 'namespaced' ? ns : undefined))}/${o.metadata.name}`
  const runBulkDelete = async () => {
    const targets = bulkTargets
    setBulkBusy(true)
    setBulkDone(0)
    let failed = 0
    for (const o of targets) {
      try {
        await deleteObject(cluster, objPathOf(o), `批量删除（列表页 ${def.kind}）`)
      } catch {
        failed++
      }
      setBulkDone(n => n + 1)
    }
    setBulkBusy(false)
    setBulkOpen(false)
    setBulkTargets([])
    setSelected([])
    if (failed) toast.error(tf('res:bulkDeletePartial', { done: targets.length - failed, failed }))
    else toast.success(tf('res:bulkDeleteDone', { n: targets.length }))
  }

  // 批量重启（参考 CLI）：逐个 workload 找其 Pod 再串行删除；进度按 workload 计
  const [restartOpen, setRestartOpen] = useState(false)
  const [restartTargets, setRestartTargets] = useState<K8sObject[]>([])
  const [restartBusy, setRestartBusy] = useState(false)
  const [restartDone, setRestartDone] = useState(0)
  const runBulkRestart = async () => {
    const targets = restartTargets
    setRestartBusy(true)
    setRestartDone(0)
    let podN = 0
    let failed = 0
    for (const o of targets) {
      const useNs = o.metadata.namespace ?? (ns || 'default')
      try {
        if (ROLLOUT_RESTARTABLE[def.kind]) {
          // 此前批量重启逐个删名下全部 RS 的 pod——滚动中连旧版本一起删(单页重启已修的
          // 故障窗口被批量路径整条带回来);改 restartedAt 注解,一个 PATCH 且走滚动策略
          await restartWorkloadRollout(cluster, objPathOf(o), '批量滚动重启（列表页）')
        } else {
          // ReplicaSet 模板不可变,无滚动机制:删 pod 是唯一选择
          const pods = await findWorkloadPods(cluster, objPathOf(o), useNs)
          let failedHere: string | null = null
          for (const p of pods) {
            try {
              await deleteObject(cluster, `${podsPath(p.metadata.namespace ?? useNs)}/${p.metadata.name}`, '删除重启（批量，ReplicaSet 无滚动机制）')
              podN++
            } catch {
              failedHere = p.metadata.name
            }
          }
          if (failedHere) failed++
        }
      } catch {
        failed++
      }
      setRestartDone(n => n + 1)
    }
    setRestartBusy(false)
    setRestartOpen(false)
    setRestartTargets([])
    setSelected([])
    if (failed) toast.error(tf('res:bulkRestartPartial', { done: targets.length - failed, failed }))
    else toast.success(tf('res:bulkRestartDone', { n: targets.length, pods: podN || 0 }))
  }

  // 行级删除（rowOps 的 destructive 项）：与详情页同一套原语（deleteObject+确认框+toast），
  // 全页一个对话框实例（PodsListPage 同式）
  const runRowDelete = async () => {
    if (!rowDel) return
    setRowDeleting(true)
    try {
      await deleteObject(cluster, objPathOf(rowDel), `UI 删除 ${def.kind}`)
      // NS 删除 200 ≠ 消失：级联回收前一直 Terminating，toast 只承诺「已发起」，
      // 终态由列表 watch 如实收敛（行消失 = 真删完）
      toast.success(
        def.kind === 'Namespace'
          ? tf('sys:nsDeleteStarted', { name: rowDel.metadata.name })
          : tf('res:deleted', { kind: def.kind, name: rowDel.metadata.name }),
      )
      setRowDel(null)
    } catch (e) {
      toast.error(tf('res:deleteFailed', { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      setRowDeleting(false)
    }
  }

  return (
    <NsStatsContext.Provider value={isNs ? nsStats : null}>
    <SaBindingsContext.Provider value={isSa ? saBindings : null}>
    <NodeUsageContext.Provider value={nodeUsage}>
    <div className="flex h-full flex-col">
      {lost && (
        <Alert className="mb-3 text-[13px]">
          <SearchX />
          <AlertDescription>{t('res:lostDeepLink')}</AlertDescription>
          <AlertAction>
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={dismissLost}
              aria-label={t('core:close')}
            >
              <X className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      )}
      {isNode && nodeMetrics.isError && (
        <Alert className="mb-3 border-caution/40 bg-caution/10 text-[13px] text-caution *:[svg]:text-caution">
          <AlertTriangle className="size-4" />
          <AlertDescription className="text-caution">{t('sys:metricsDownBanner')}</AlertDescription>
        </Alert>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-medium">{def.label}</h1>
        <span className="whitespace-nowrap text-[13px] text-muted-foreground tabular-nums">
          {def.scope === 'cluster' ? t('res:scopeCluster') : ns ? tf('res:scopeNamespace', { ns }) : t('res:scopeAllNamespaces')}
          {' · '}
          <span data-flash={countFlash || undefined} onAnimationEnd={countFlashEnd}>
            {shownCount}
          </span>
          {' · '}
          {lastSync != null && tf('res:syncedAt', { time: new Date(lastSync).toLocaleTimeString('zh-CN', { hour12: false }) })}
        </span>
        {reconnecting && !forbidden && (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-caution">
            <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-caution" />
            {t('res:reconnecting')}
          </span>
        )}
        {/* 窄屏：筛选/搜索整组换到第二行；搜索框弹性占满剩余宽度 */}
        {selected.length > 0 && canBulkRestart && (
          <Button
            variant="outline"
            onClick={() => {
              const snap = selectedRowsRef.current ?? selected
              if (snap.length === 0) return
              setRestartTargets(snap); setRestartOpen(true)
            }}
          >
            <RotateCcw className="size-3.5" />
            {tf('res:bulkRestart', { n: selected.length })}
          </Button>
        )}
        {selected.length > 0 && canDelete && (
          <Button
            variant="destructive"
            onClick={() => {
              const snap = selectedRowsRef.current ?? selected
              if (snap.length === 0) return
              setBulkTargets(snap); setBulkOpen(true)
            }}
          >
            <Trash2 className="size-3.5" />
            {tf('res:bulkDelete', { n: selected.length })}
          </Button>
        )}
        <div className="ml-auto flex w-full items-center gap-2 @sm/main:w-auto">
          <ExportButton
            items={() => filteredRowsRef.current ?? visible}
            def={def}
            cluster={cluster}
            ns={ns}
            // 选中集与批量删除同源（高#1）：点击时刻取 filteredSelected 快照
            selected={() => selectedRowsRef.current ?? []}
          />
          {/* 结构化编辑器替代裸 YAML 新建：NetPol 白名单语义、Ingress 流量入口、HPA 指标 target 均易写错 */}
          {ns && def.kind === 'NetworkPolicy' ? (
            <NetworkPolicyEditor cluster={cluster} ns={ns} allowed={canCreate} reason={deniedReason(checks[1])} />
          ) : ns && def.kind === 'Ingress' ? (
            <IngressEditor cluster={cluster} ns={ns} allowed={canCreate} reason={deniedReason(checks[1])} />
          ) : ns && def.kind === 'HorizontalPodAutoscaler' ? (
            <HpaEditor cluster={cluster} ns={ns} allowed={canCreate} reason={deniedReason(checks[1])} />
          ) : (
            <GatedButton allowed={canCreate} reason={deniedReason(checks[1])} variant="outline" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" />
              {t('res:create')}
            </GatedButton>
          )}
          {/* ns 单一来源=URL：选择器改 ns 即换列表路由（watch 也按该 ns 收敛）。
              带 ns 时同样显示——它是在 ns 之间/回全部命名空间切换的出口 */}
          {def.scope === 'namespaced' && (
            <NamespaceFilter
              cluster={cluster}
              value={ns ?? null}
              onChange={next => navigate(listRoute(def, cluster, next ?? undefined))}
              open={nsPickerOpen}
              onOpenChange={setNsPickerOpen}
            />
          )}
          <div className="relative min-w-0 flex-1 @sm/main:w-56 @sm/main:flex-none">
            <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filter}
              onChange={e => setFilter(e.target.value)}
              placeholder={t('res:filterName')}
              title={t('res:filterNameTip')}
              className={cn('w-full pl-8', filter && 'pr-7')}
            />
            {filter && (
              <button
                type="button"
                aria-label={t('res:clearFilter')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                onClick={() => setFilter('')}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {forbidden ? (
          <Empty className="h-full gap-3 rounded-lg border bg-card p-6">
            <EmptyHeader className="gap-2">
              <EmptyMedia variant="icon" className="text-muted-foreground">
                <Lock className="size-4" />
              </EmptyMedia>
              <EmptyTitle className="text-[13px]">{t('res:noPermissionTitle')}</EmptyTitle>
              <EmptyDescription className="text-[13px]">{t('res:noPermissionDesc')}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="gap-1.5">
              <Alert variant="destructive" className="w-full text-[13px]">
                <AlertTitle className="text-[13px]">{t('res:rbacDeniedTitle')}</AlertTitle>
                <AlertDescription className="text-[13px]">{t('res:rbacDeniedDesc')}</AlertDescription>
              </Alert>
            </EmptyContent>
          </Empty>
        ) : loading ? (
          <div className="space-y-2 rounded-lg border bg-card p-3 motion-safe:transition-opacity motion-safe:duration-100">
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-11/12" />
            <Skeleton className="h-5 w-5/6" />
            <Skeleton className="h-5 w-2/3" />
          </div>
        ) : error != null && items.length === 0 ? (
          // 首帧起就失败且退避重试仍无数据：把真实错误亮出来，而非「暂无资源」假空态。
          // 判据看 items 而非 visible（审计⑥）：数据已在手、watch 事后报错时搜空是
          // 「无匹配」不是「加载失败」——错态不得顶掉过滤态
          <Alert variant="destructive" className="my-4">
            <AlertTitle>{t('res:listError')}</AlertTitle>
            <AlertDescription>{tf('res:loadFailed', { msg: error })}</AlertDescription>
          </Alert>
        ) : visible.length === 0 ? (
          filter ? (
            <Empty className="h-full gap-3 rounded-lg border bg-card p-6">
              <EmptyHeader className="gap-2">
                <EmptyMedia variant="icon" className="text-muted-foreground">
                  <SearchX className="size-4" />
                </EmptyMedia>
                <EmptyTitle className="text-[13px]">{t('res:noMatchTitle')}</EmptyTitle>
                <EmptyDescription className="text-[13px]">{tf('res:noMatchDesc', { filter })}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Empty className="h-full gap-3 rounded-lg border bg-card p-6">
              <EmptyHeader className="gap-2">
                <EmptyMedia variant="icon" className="text-muted-foreground">
                  <PackageOpen className="size-4" />
                </EmptyMedia>
                <EmptyTitle className="text-[13px]">{t('res:noResourcesTitle')}</EmptyTitle>
                <EmptyDescription className="text-[13px]">
                  {def.scope === 'cluster' ? t('res:noResourcesCluster') : ns ? tf('res:noResourcesNamespace', { ns }) : t('res:noResourcesAllNs')}
                </EmptyDescription>
              </EmptyHeader>
              {/* 定名 ns 下为空，换个 ns 可能就有货：直达选择器（cluster scope 无 ns 概念，不显示） */}
              {def.scope === 'namespaced' && ns && (
                <EmptyContent className="gap-2">
                  <Button variant="outline" size="sm" onClick={() => setNsPickerOpen(true)}>
                    {t('res:switchNs')}
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          )
        ) : (
          // 骨架 → 表格的切换补一次淡入：@starting-style 只在节点插入时提供起始值，
          // 只淡外层，不动行（行重排时外层不重挂，不会闪）
          <div className="motion-safe:starting:opacity-0 motion-safe:transition-opacity motion-safe:duration-120">
            <ResourceDataTable
              columns={cols}
              rows={visible}
              rowKey={o => o.metadata.uid}
              onRowClick={o =>
                navigate(detailRoute(def, cluster, def.scope === 'cluster' ? 'cluster' : (o.metadata.namespace ?? ns ?? ''), o.metadata.name))
              }
              nameHref={o =>
                detailRoute(def, cluster, def.scope === 'cluster' ? 'cluster' : (o.metadata.namespace ?? ns ?? ''), o.metadata.name)
              }
              onFilteredCount={setFilteredCount}
              filteredRowsRef={filteredRowsRef}
              selectedRowsRef={selectedRowsRef}
              pageIndex={urlPage}
              onPageIndexChange={setPage}
              // 选中集是批量删除与批量重启共同的输入：只卡 canDelete 会让
              // update-only 用户的批量重启永久不可达
              onSelectionChange={canDelete || canBulkRestart ? setSelected : undefined}
              // 行级问 AI：列表页路由不产生资源上下文，提问文本自带 kind/ns/name
              askRow={o =>
                askAi(tf('ai:askDiagnoseRow', { kind: def.kind, ns: o.metadata.namespace ?? '-', name: o.metadata.name }))
              }
            />
          </div>
        )}
      </div>
      <CreateResourceDialog
        open={createOpen}
        onOpenChange={v => {
          setCreateOpen(v)
          // 关闭即清克隆预填：下一次「新建」回到 kind 模板，不残留克隆语境
          if (!v) setClone(null)
        }}
        cluster={cluster}
        ns={ns}
        allDefs={defMap}
        initialText={clone?.text ?? BUILTIN_TEMPLATES[def.kind] ?? ''}
        cloneSource={clone ? { kind: clone.kind, name: clone.name } : null}
      />
      {/* 行级删除确认：形态/文案同通用详情页（res:deleteTitle/deleteDesc）；
          NS 例外（P0-4）——删 NS = 蒸发整个分区，通用「将永久删除 kind「名」」给不了
          任何犹豫材料：换 NS 专用文案（清点行 + Terminating 硬提示） */}
      <AlertDialog open={rowDel != null} onOpenChange={o => { if (!o && !rowDeleting) setRowDel(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="whitespace-nowrap">{tf('res:deleteTitle', { name: rowDel?.metadata.name ?? '' })}</AlertDialogTitle>
            <AlertDialogDescription>
              {def.kind === 'Namespace' ? (
                <>
                  <span className="block">{t('sys:nsDeleteDesc')}</span>
                  {/* 清点行：页级 pods 聚合到手才列，在途/失败不出行——绝不猜 0 */}
                  {rowDel && (() => {
                    const v = nsStats.pods?.get(rowDel.metadata.name)
                    if (!v) return null
                    return v.total === 0 ? (
                      <span className="mt-1.5 block">{t('sys:nsDeleteEmpty')}</span>
                    ) : (
                      <span className="mt-1.5 block text-caution">
                        {tf('sys:nsDeleteCascade', { items: `Pod ${v.ready}/${v.total}` })}
                      </span>
                    )
                  })()}
                  {/* 硬提示：不依赖任何异步数据，点确认前必然可见 */}
                  <span className="mt-1.5 block text-caution">{t('sys:nsDeleteTerminating')}</span>
                </>
              ) : (
                tf('res:deleteDesc', { kind: def.kind, name: rowDel?.metadata.name ?? '' })
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('res:cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={rowDeleting} onClick={() => void runRowDelete()}>
              {rowDeleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              {t('res:delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* 行级聚合日志（Job 首批）：复用 WorkloadLogsDialog 原语；行带自己的 ns（全部命名空间视图下与列表 ns 不同） */}
      {rowLogs && (
        <WorkloadLogsDialog
          open
          onOpenChange={v => { if (!v) setRowLogs(null) }}
          cluster={cluster}
          ns={rowLogs.metadata.namespace ?? ns ?? 'default'}
          path={itemPath(def, rowLogs.metadata.namespace ?? ns ?? 'default', rowLogs.metadata.name)}
          name={rowLogs.metadata.name}
        />
      )}
      {/* 行级「编辑键值」（ConfigMap/Secret）：隐藏宿主 + 程序化触发直达对话框（见
          kvEdit state 注释）。obj 必须补 kind——LIST 行不带 TypeMeta，组件认不出 kind
          会渲染 null；保存后列表由 watch 收敛，无需 onSaved 刷新 */}
      {kvEdit && (
        <div ref={kvHostRef} className="hidden">
          <KeyValueEditor
            cluster={cluster}
            ns={kvEdit.o.metadata.namespace ?? ns ?? 'default'}
            name={kvEdit.o.metadata.name}
            obj={{ ...(kvEdit.o as unknown as Record<string, unknown>), kind: def.kind }}
            allowed={canUpdate}
            reason={deniedReason(checks[3])}
          />
        </div>
      )}
      {/* 行级「扩容」（PVC）：PvcExpandButton 自带 SC 预检/只增校验/异步 resize 提示，
          宿主只按行对象喂参（全部命名空间视图下 ns 取行自己的） */}
      {expandPvc && (
        <div ref={expandHostRef} className="hidden">
          <PvcExpandButton
            cluster={cluster}
            ns={expandPvc.o.metadata.namespace ?? ns ?? 'default'}
            name={expandPvc.o.metadata.name}
            pvc={expandPvc.o as unknown as Record<string, unknown>}
            allowed={canPatch}
          />
        </div>
      )}
      <AlertDialog open={bulkOpen} onOpenChange={v => !bulkBusy && setBulkOpen(v)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tf('res:bulkDeleteTitle', { kind: def.label, n: bulkTargets.length })}</AlertDialogTitle>
            <AlertDialogDescription>
              {tf('res:bulkDeleteDesc', { n: bulkTargets.length, names: bulkTargets.slice(0, 5).map(o => o.metadata.name).join(', ') + (bulkTargets.length > 5 ? '…' : '') })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {bulkBusy && (
            <div className="space-y-1.5">
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className="h-full origin-left bg-destructive transition-transform" style={{ transform: `scaleX(${bulkDone / Math.max(bulkTargets.length, 1)})` }} />
              </div>
              <div className="text-xs text-muted-foreground tabular-nums">{tf('res:bulkDeleteProgress', { done: bulkDone, total: bulkTargets.length })}</div>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={bulkBusy}>{t('res:cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={e => { e.preventDefault(); void runBulkDelete() }} disabled={bulkBusy}>
              {bulkBusy ? t('res:bulkDeleting') : tf('res:bulkDelete', { n: bulkTargets.length })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={restartOpen} onOpenChange={v => !restartBusy && setRestartOpen(v)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tf('res:bulkRestartTitle', { kind: def.label, n: restartTargets.length })}</AlertDialogTitle>
            <AlertDialogDescription>
              {/* 中#2：确认文案与实义一致——rollout kind（STS/DS/Deployment）实际只
                  PATCH restartedAt 由控制器滚动替换，不是「删除全部 Pod」（那才是
                  ReplicaSet 分支的真实行为）；单页重启同款 restartRolloutDesc 口径 */}
              {ROLLOUT_RESTARTABLE[def.kind]
                ? tf('res:bulkRestartRolloutDesc', { n: restartTargets.length, names: restartTargets.slice(0, 5).map(o => o.metadata.name).join(', ') + (restartTargets.length > 5 ? '…' : '') })
                : tf('res:bulkRestartDesc', { n: restartTargets.length, names: restartTargets.slice(0, 5).map(o => o.metadata.name).join(', ') + (restartTargets.length > 5 ? '…' : '') })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {restartBusy && (
            <div className="space-y-1.5">
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className="h-full origin-left bg-primary transition-transform" style={{ transform: `scaleX(${restartDone / Math.max(restartTargets.length, 1)})` }} />
              </div>
              <div className="text-xs text-muted-foreground tabular-nums">{tf('res:bulkRestartProgress', { done: restartDone, total: restartTargets.length })}</div>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restartBusy}>{t('res:cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={e => { e.preventDefault(); void runBulkRestart() }} disabled={restartBusy}>
              {restartBusy ? t('res:bulkRestarting') : tf('res:bulkRestart', { n: restartTargets.length })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
    </NodeUsageContext.Provider>
    </SaBindingsContext.Provider>
    </NsStatsContext.Provider>
  )
}

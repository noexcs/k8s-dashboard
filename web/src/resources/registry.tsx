// 资源注册表：全部内置 kind 的元信息 + 列表列定义。
// 通用列表页/详情页/侧栏导航都从这里取数（Phase A 核心）。
// 列渲染按 kind 窄类型（types.ts「通用资源页」节）；列表页在唯一渲染边界做一次转换。
import type { ReactNode } from 'react'
// lucide 已占用 Link(导航图标),路由链组件改名 RouterLink
import { Link as RouterLink, useParams } from 'react-router-dom'
import {
  Anchor,
  Bell,
  CalendarClock,
  Clock,
  Container,
  Copy,
  Cylinder,
  Database,
  FileText,
  Flag,
  Folder,
  Gauge,
  GitBranch,
  Globe,
  HardDrive,
  Key,
  Layers,
  LifeBuoy,
  Link,
  Link2,
  Lock,
  LockKeyhole,
  MapPin,
  Network,
  Radio,
  Scale,
  Server,
  Shield,
  SlidersHorizontal,
  Timer,
  UserRound,
  Waypoints,
  type LucideIcon,
  Activity,
  Aperture,
  Archive,
  Atom,
  BadgeCheck,
  Braces,
  BellRing,
  Binary,
  Blocks,
  Cable,
  Compass,
  Diamond,
  Disc3,
  Fingerprint,
  Flame,
  Gem,
  GitMerge,
  Hexagon,
  Octagon,
  Orbit,
  Pentagon,
  Puzzle,
  Rocket,
  Shapes,
  Stamp,
  Terminal,
  Triangle,
  Unlock,
  Unplug,
  Webhook,
  Wind,
} from 'lucide-react'
import type {
  ConfigMap,
  CronJob,
  DaemonSet,
  Deployment,
  Endpoints,
  HorizontalPodAutoscaler,
  Ingress,
  Job,
  K8sObject,
  Namespace,
  NetworkPolicy,
  Node,
  PersistentVolume,
  PodDisruptionBudget,
  PriorityClass,
  ReplicaSet,
  Role,
  RuntimeClass,
  Secret,
  Service,
  StatefulSet,
  StorageClass,
} from '@/api/types'
import { age, fmtTime, shortTime } from '@/lib/format'
import { severityTone, toneChip, toneText, type Tone } from '@/lib/tone'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { NodeUsageCell } from '@/components/UsageCell'
import { IngressClassCell } from '@/components/IngressClassCell'
import { NsPodCountCell, NsQuotaCell } from '@/components/NsStatsCell'
import { SaBindingsCell } from '@/components/SaBindingsCell'
import { buildBars, type Bar } from '@/components/NsQuotaChip'
import { t, tf } from '@/i18n'

type ResourceScope = 'namespaced' | 'cluster'
export type NavSection = 'workloads' | 'network' | 'storage' | 'nodes' | 'config' | 'other'

export interface Col<T extends K8sObject = K8sObject> {
  key: string
  label: string
  width?: string // 未填 = 1fr（留给 name 列）
  align?: 'left' | 'right'
  /** 排序/筛选用的原始值；不填 = 该列不可排序/筛选（ResourceDataTable 读取） */
  value?: (o: T) => string | number | undefined
  /** F40-F1:k8s Quantity 字符串列(cpu/mem/capacity)标 'quantity' 走数值排序——
      自动采样 typeof 对串恒 text,「10 核」会排「8 核」前 */
  sort?: 'quantity'
  /** 列筛选形态：select = 低基数字段用取值复选列表；缺省 text = 子串输入 */
  filter?: 'text' | 'select'
  /** 表头说明 tooltip 的 i18n key（N2/N4）：口径类列（用量等）悬停一句，不弹窗不遮行 */
  tip?: string
  render: (o: T) => ReactNode
}

export interface ResourceDef<T extends K8sObject = K8sObject> {
  kind: string
  /** 侧栏显示名 */
  label: string
  group: string // '' = core
  version: string
  resource: string // 复数资源名
  scope: ResourceScope
  section: NavSection
  /** 链接到专用列表页（相对 /c/:cluster/ 的路径段）；不填走通用页 */
  dedicated?: string
  /** 专用详情页路由前缀（相对 /c/:cluster/，接 /:name）；不填走通用详情 */
  dedicatedDetail?: string
  columns?: Col<T>[]
  /** CRD printer columns：追加在通用基础列（name/ns/age）之后（colsFor 组装） */
  printer?: Col<T>[]
  /** CRD 注解 k8s-dashboard.dev/icon 声明的图标名（lucide 白名单，小写匹配）；内置 kind 不填 */
  iconName?: string
}

// ---------- 列渲染工具（多调用点共享同一视觉规则） ----------

function cell(node: ReactNode, cls = '', title?: string): ReactNode {
  if (node == null || node === '' || node === '-') return <span className="text-muted-foreground">-</span>
  return <span className={cls} title={title}>{node}</span>
}

// 新手#4：就绪比例的红色数字不自明——悬停交代「就绪/期望」口径（与 pausedValTip 红标解释
// 同族）。默认就绪/期望副本；Job 的完成数走 doneRatioTip 口径，不套副本语义。
function readyRatio(a: number | undefined, d: number | undefined, tipKey = 'res:readyRatioTip'): ReactNode {
  const avail = a ?? 0
  const total = d ?? 0
  const ok = total > 0 && avail >= total
  return <span className={`tabular-nums ${ok ? 'text-positive' : total > 0 && avail === 0 ? 'text-negative' : 'text-caution'}`} title={tf(tipKey, { a: avail, d: total })}>{avail}/{total}</span>
}

// SC 默认判定口径 = 注解（含已弃用 beta 前缀键）值为 "true"，与 k8s 文档/kubectl/
// headlamp 一致。只看注解不看 labels：真实集群（本地经 API 只读核实）只在
// annotations 携带该信号，labels 口径会让徽章对真默认永远不亮。
const SC_DEFAULT_KEYS = [
  'storageclass.kubernetes.io/is-default-class',
  'storageclass.beta.kubernetes.io/is-default-class',
]
const isDefaultSc = (o: StorageClass): boolean =>
  SC_DEFAULT_KEYS.some(k => o.metadata.annotations?.[k] === 'true')

// PV/PVC 共用 phase tone 口径(#8 拉齐两表):Bound=真实绑定(positive,severityTone 不
// 认识该词必须显式);Released=PVC 已删而卷仍挂着 claimRef,常需管理员介入清理→caution;
// Available=空闲中性、Pending/Failed/Lost 交 severityTone 查表。
const phaseTone = (phase: string | undefined): Tone =>
  phase === 'Bound' ? 'positive' : phase === 'Released' ? 'caution' : severityTone(phase)

// PV 列表 claim 列单元:claimRef → PVC 详情链。Released 行照链——claimRef 仍是该卷
// 最近的绑定事实,PVC 现在是否存在由目标页诚实回答,卷状态由同表 phase 列的 tone 色承担。
// 行本身有 onClick 导航,列内链必须 stopPropagation(ResourceDataTable nameHref 格同款);
// cluster 就地取自路由段,同 IngressClassCell/NsQuotaChip。
function PvClaimCell({ ns, name }: { ns: string; name: string }) {
  const { cluster } = useParams()
  return (
    <RouterLink
      to={detailRoute(RESOURCE_MAP.PersistentVolumeClaim, cluster ?? '', ns, name)}
      onClick={e => e.stopPropagation()}
      title={`${ns}/${name}`}
      className="block min-w-0 truncate rounded font-mono text-xs hover:underline"
    >
      {ns}/{name}
    </RouterLink>
  )
}

// PVC 列表 volume 列单元：spec.volumeName → PV 详情链（PV 是 cluster scope，
// detailRoute 用 'cluster' 占位段）。PvClaimCell 同款：行有 onClick 导航，列内链
// stopPropagation；mono 截断风格同款。PV 现在是否存在由目标页诚实回答，
// 绑定状态由同表 phase 列的 tone 色承担（Pending 行 volumeName 为空 → '-'）。
function PvcVolumeCell({ name }: { name: string }) {
  const { cluster } = useParams()
  return (
    <RouterLink
      to={detailRoute(RESOURCE_MAP.PersistentVolume, cluster ?? '', 'cluster', name)}
      onClick={e => e.stopPropagation()}
      title={name}
      className="block min-w-0 truncate rounded font-mono text-xs hover:underline"
    >
      {name}
    </RouterLink>
  )
}

// ---------- RBAC 绑定列单元（RB/CRB 的 SUBJECTS/ROLE 列，RBAC 报告 Top3#1） ----------

// types.ts 窄类型不带 subjects/roleRef 字段面，按 API 原样就地声明（同 QuotaDoc 口径）；
// RB/CRB 两种 binding 形状一致，共用一个视图类型出列。
interface RbacSubject {
  kind?: string
  name?: string
  namespace?: string
}
interface RbacRoleRef {
  kind?: string
  name?: string
}
interface BindingDoc extends K8sObject {
  subjects?: RbacSubject[]
  roleRef?: RbacRoleRef
}

// SUBJECTS 列：纯数字零信息（数字时代找「谁绑了这个 SA」= 逐行点开切 YAML）。
// 可读口径 = 首主体名 + 「+N」折叠，hover title 给全量「kind/name/namespace」行。
function SubjectsCell({ subjects }: { subjects?: RbacSubject[] }) {
  const n = subjects?.length ?? 0
  if (n === 0) return cell(0, 'font-mono text-xs')
  const first = subjects![0]
  return (
    <span
      className="block min-w-0 truncate text-xs"
      title={subjects!.map(s => [s.kind ?? '?', s.name ?? '?', s.namespace].filter(Boolean).join('/')).join('\n')}
    >
      <span className="font-mono">{first.name ?? '?'}</span>
      {n > 1 && <span className="text-muted-foreground"> +{n - 1}</span>}
    </span>
  )
}

// 角色引用列：roleRef → Role/ClusterRole 详情链（Role 按行自身 ns 解析；CRB 行无 ns 上下文，
// 其 roleRef 指向 namespaced Role 属非法形态，只给文本不硬拼死链）。行 onClick 导航，
// 列内链 stopPropagation（PvClaimCell 同款）。
function RoleRefCell({ roleRef, ns }: { roleRef?: RbacRoleRef; ns: string }) {
  const { cluster } = useParams()
  const name = roleRef?.name
  if (!name) return cell(undefined)
  const kind = roleRef?.kind ?? ''
  // F38-P3:hasOwn 纪律第五处——roleRef.kind API 侧无枚举校验,`kind:"toString"`
  // 命中原型成员拼出 /r/undefined/ 死链(同型已修 GlobalSearch/site-header/
  // ResourceListPage/crds,本处是这张表最后一处裸查)
  const def = Object.hasOwn(RESOURCE_MAP, kind) ? RESOURCE_MAP[kind] : undefined
  const resolvable = def && (def.scope === 'cluster' || (ns !== '' && ns !== 'cluster'))
  if (!resolvable) return cell(`${kind}/${name}`, 'font-mono text-xs')
  return (
    <RouterLink
      to={detailRoute(def, cluster ?? '', def.scope === 'cluster' ? 'cluster' : ns, name)}
      onClick={e => e.stopPropagation()}
      title={`${kind}/${name}`}
      className="block min-w-0 truncate rounded font-mono text-xs hover:underline"
    >
      {name}
    </RouterLink>
  )
}

// RB 按行 ns 解析 roleRef，CRB 无行 ns（其 roleRef 合法目标只有 ClusterRole）。
const bindingRoleRefCol = (nsOf: (o: BindingDoc) => string): Col<BindingDoc> => ({
  key: 'roleRef',
  label: 'rbac:colRole',
  width: '150px',
  value: o => o.roleRef?.name,
  filter: 'text',
  render: o => <RoleRefCell roleRef={o.roleRef} ns={nsOf(o)} />,
})
const bindingSubjectsCol: Col<BindingDoc> = {
  key: 'subjects',
  label: 'res:colSubjects',
  width: '150px',
  value: o => (o.subjects ?? []).map(s => s.name ?? '').join(' '),
  filter: 'text',
  render: o => <SubjectsCell subjects={o.subjects} />,
}

// ---------- 各 kind 的列 ----------

const deploymentCols: Col<Deployment>[] = [
  {
    key: 'name',
    label: 'res:colName',
    value: o => o.metadata.name,
    filter: 'text',
    // high#1：spec.paused=true 的 Deployment 与健康行此前无差（ready 比照显 3/3 绿）——
    // 暂停是「改镜像不会生效」级别的运维事实，必须列表一眼可见。名旁 caution 点+文，
    // 与 CronJob suspend 列同族口径（caution 色 + 已暂停）；types.ts 窄类型不带 paused，
    // 就地 cast（cronJobCols lastok 列同款），暂停非默认态、仅 true 才出标记
    render: o => {
      const paused = (o.spec as { paused?: boolean } | undefined)?.paused === true
      return (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span>
          {paused && (
            <span className="flex shrink-0 items-center gap-1 text-[11px] text-caution" title={t('res:pausedValTip')}>
              <span className="size-1.5 shrink-0 rounded-full bg-caution" />
              {t('res:pausedVal')}
            </span>
          )}
        </span>
      )
    },
  },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'ready', label: 'res:colReady', width: '60px', render: o => cell(readyRatio(o.status?.availableReplicas, o.spec?.replicas)) },
  { key: 'updated', label: 'res:colUpdated', width: '56px', align: 'right', value: o => o.status?.updatedReplicas, filter: 'select', render: o => cell(o.status?.updatedReplicas, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const statefulSetCols: Col<StatefulSet>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'ready', label: 'res:colReady', width: '60px', render: o => cell(readyRatio(o.status?.readyReplicas, o.spec?.replicas)) },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const daemonSetCols: Col<DaemonSet>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'ready', label: 'res:colReadyDesired', width: '80px', render: o => cell(readyRatio(o.status?.numberReady, o.status?.desiredNumberScheduled)) },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const replicaSetCols: Col<ReplicaSet>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'ready', label: 'res:colReady', width: '60px', render: o => cell(readyRatio(o.status?.readyReplicas, o.spec?.replicas)) },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const jobCols: Col<Job>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'done', label: 'res:colSucceeded', width: '70px', render: o => cell(readyRatio(o.status?.succeeded, o.spec?.completions ?? 1, 'res:doneRatioTip')) },
  // #14:计数列复选漏斗=对每个数字勾一遍,零信息;降级 text 子串输入
  { key: 'failed', label: 'res:colFailed', width: '48px', align: 'right', value: o => o.status?.failed ?? 0, filter: 'text', render: o => cell(o.status?.failed ?? 0, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const cronJobCols: Col<CronJob>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'schedule', label: 'res:colSchedule', width: '110px', value: o => o.spec?.schedule, filter: 'text', render: o => cell(o.spec?.schedule, 'font-mono text-xs') },
  { key: 'suspend', label: 'res:colStatus', width: '56px', value: o => (o.spec?.suspend ? 'suspended' : 'active'), filter: 'select', render: o => (o.spec?.suspend ? cell(t('res:valSuspended'), 'text-caution', t('res:valSuspendedTip')) : cell(t('res:valActive'), 'text-positive')) },
  { key: 'last', label: 'res:colLastSchedule', width: '110px', value: o => o.status?.lastScheduleTime, render: o => cell(shortTime(o.status?.lastScheduleTime)) },
  {
    // 「active 但从未跑成功」此前显示绿色「启用」——列只看 spec.suspend，结果面全无
    key: 'lastok',
    label: 'sys:lastSuccess',
    width: '120px',
    value: o => (o.status as { lastSuccessTime?: string } | undefined)?.lastSuccessTime,
    render: o => {
      const okT = (o.status as { lastSuccessTime?: string } | undefined)?.lastSuccessTime
      const schT = o.status?.lastScheduleTime
      if (!okT) return cell(t('sys:neverSucceeded'), 'text-destructive')
      // active>0 = 最近调度派生的 Job 仍在正常跑——长任务期间 schT>okT 是常态不是事故，
      // 备份类 CronJob 不该每天有大段时间顶琥珀假警示（与 Job 三态同口吻）
      const activeN = (o.status as { active?: unknown[] } | undefined)?.active?.length ?? 0
      if (activeN > 0) return cell(t('sys:jobRunning'), 'text-muted-foreground')
      if (schT && schT > okT) return cell(t('sys:latestRunPending'), 'text-caution')
      return cell(shortTime(okT))
    },
  },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const serviceCols: Col<Service>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'type', label: 'res:colType', width: '80px', value: o => o.spec?.type ?? 'ClusterIP', filter: 'select', render: o => cell(o.spec?.type ?? 'ClusterIP') },
  { key: 'ip', label: 'res:colClusterIp', width: '120px', value: o => o.spec?.clusterIP, filter: 'text', render: o => cell(o.spec?.clusterIP, 'font-mono text-xs') },
  {
    key: 'ports', label: 'res:colPorts', width: '110px',
    render: o => cell((o.spec?.ports ?? []).map(p => `${p.port}${p.protocol ? ':' + p.protocol : ''}`).join(' '), 'font-mono text-xs'),
  },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const ingressCols: Col<Ingress>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'class', label: 'res:colClass', width: '90px', value: o => o.spec?.ingressClassName, filter: 'text', render: o => (o.spec?.ingressClassName ? <IngressClassCell name={o.spec.ingressClassName} /> : cell(o.spec?.ingressClassName, 'font-mono text-xs')) },
  { key: 'host', label: 'res:colHost', width: '120px', value: o => o.spec?.rules?.[0]?.host, filter: 'text', render: o => cell(o.spec?.rules?.[0]?.host, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const networkPolicyCols: Col<NetworkPolicy>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'types', label: 'res:colPolicyTypes', width: '140px', value: o => (o.spec?.policyTypes ?? []).join(', '), filter: 'text', render: o => cell((o.spec?.policyTypes ?? []).join(', ')) },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const endpointsCols: Col<Endpoints>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'addrs', label: 'res:colAddrCount', width: '60px', align: 'right', value: o => o.subsets?.[0]?.addresses?.length ?? 0, filter: 'text', render: o => cell(o.subsets?.[0]?.addresses?.length ?? 0, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]

// ---------- EndpointSlice(#1:Endpoints 的分片后继,侧栏网络分区与其并列) ----------

// types.ts 无 EndpointSlice 字段面,就地声明窄视图类型(BindingDoc/QuotaDoc 同款口径)。
// slice 由 endpoint controller 以 Service 为 owner 生成,ownerReferences[kind=Service]
// 是列表侧唯一的「这块后端属于哪个 Service」线索。
interface EndpointSliceDoc extends K8sObject {
  addressType?: string
  endpoints?: { addresses?: string[]; conditions?: { ready?: boolean } }[]
  ports?: { name?: string; protocol?: string; port?: number }[]
}

// 端点计数聚合(全 endpoints 条目合并):总数=addresses 求和;就绪=ready≠false。
// ready 省略=k8s API 文档明示的未知态、消费者应按就绪处理——按未就绪算会把
// 健康端点少报成事故,诚实原则双向适用。
const epsCounts = (o: EndpointSliceDoc) => {
  let total = 0
  let ready = 0
  for (const e of o.endpoints ?? []) {
    const n = e.addresses?.length ?? 0
    total += n
    if (e.conditions?.ready !== false) ready += n
  }
  return { total, ready }
}

// 端口摘要:与详情页 epsPortLabel 同式——name:port,协议 TCP 省略不噪。
const epsPortsText = (o: EndpointSliceDoc) =>
  (o.ports ?? [])
    .map(p => `${p.name ? `${p.name}:` : ''}${p.port ?? '?'}${p.protocol && p.protocol !== 'TCP' ? `/${p.protocol}` : ''}`)
    .join(' ')

// 所属 Service → Service 详情链(PvClaimCell 同款:行有 onClick 导航,列内链 stopPropagation)。
// 非 Service 生成的 slice(外部管理器直写)= 真·无主,'-' 不硬拼死链。
function EpsServiceCell({ ns, name }: { ns: string; name: string }) {
  const { cluster } = useParams()
  return (
    <RouterLink
      to={detailRoute(RESOURCE_MAP.Service, cluster ?? '', ns, name)}
      onClick={e => e.stopPropagation()}
      title={`Service/${name}`}
      className="block min-w-0 truncate rounded font-mono text-xs hover:underline"
    >
      {name}
    </RouterLink>
  )
}

const endpointSliceCols: Col<EndpointSliceDoc>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  {
    key: 'svc', label: 'net:colSvc', width: '130px',
    value: o => o.metadata.ownerReferences?.find(r => r.kind === 'Service')?.name,
    filter: 'text',
    render: o => {
      const svc = o.metadata.ownerReferences?.find(r => r.kind === 'Service')
      return svc ? <EpsServiceCell ns={o.metadata.namespace ?? ''} name={svc.name} /> : cell(undefined)
    },
  },
  // #14:计数列漏斗一律 text(数字取值复选零信息)
  { key: 'addrs', label: 'net:colEndpointCount', width: '64px', align: 'right', value: o => epsCounts(o).total, filter: 'text', render: o => cell(epsCounts(o).total, 'font-mono text-xs') },
  { key: 'ready', label: 'net:colReadyCount', width: '64px', align: 'right', value: o => epsCounts(o).ready, filter: 'text', render: o => cell(epsCounts(o).ready, 'font-mono text-xs') },
  { key: 'ports', label: 'res:colPorts', width: '130px', value: epsPortsText, filter: 'text', render: o => cell(epsPortsText(o), 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
// types.ts 的 PVC 窄类型没有 volumeName/resources 字段面，就地扩视图
//（同 BindingDoc/SecretDoc 口径，按 API 原样列全所需字段）。
interface PvcDoc extends K8sObject {
  spec?: {
    storageClassName?: string
    /** 绑定后由控制器写入的 PV 名；未绑定（Pending）不存在该字段 */
    volumeName?: string
    /** 只取 requests.storage（容量列请求侧）；limits k8s 不用于 PVC */
    resources?: { requests?: Record<string, string> }
  }
  status?: { phase?: string; capacity?: { storage?: string } }
}

// PVC 容量列文案（存储报告 ③-6 后半）：请求 spec.resources.requests.storage →
// 实际 status.capacity.storage。两者都有且不等 = 扩容已提交未生效、静态卷大于申请
// 这类运维要盯的事实，显式双值；不特别着色不造 tone。相等或无请求显单值；
// 无实际容量（含未绑定）显 '-'：请求值不代表已交付容量，不能摆成已交付的样子。
const pvcCapText = (o: PvcDoc): string | undefined => {
  const req = o.spec?.resources?.requests?.storage
  const act = o.status?.capacity?.storage
  if (!act) return undefined
  return req && req !== act ? `${req} → ${act}` : act
}
const pvcCols: Col<PvcDoc>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  // #8 与 PV 表同色:Bound 绿 / Pending 琥珀 / Lost 兜底(同 phaseTone 口径)
  { key: 'phase', label: 'res:colPhase', width: '80px', value: o => o.status?.phase, filter: 'select', render: o => cell(o.status?.phase, toneText[phaseTone(o.status?.phase)]) },
  { key: 'cap', label: 'res:colCapacity', width: '70px', align: 'right', value: pvcCapText, sort: 'quantity', filter: 'text', render: o => cell(pvcCapText(o), 'font-mono text-xs whitespace-nowrap') },
  // 「这个申请占的是哪块盘」= PV claim 列的镜像(存储报告 ③-6 后半),紧邻状态/容量;未绑定 '-'
  {
    key: 'volume', label: 'sc:colVolume', width: '150px',
    value: o => o.spec?.volumeName,
    filter: 'text',
    render: o => (o.spec?.volumeName ? <PvcVolumeCell name={o.spec.volumeName} /> : cell(undefined)),
  },
  { key: 'sc', label: 'res:colStorageClass', width: '130px', value: o => o.spec?.storageClassName, filter: 'text', render: o => cell(o.spec?.storageClassName, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const pvCols: Col<PersistentVolume>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'phase', label: 'res:colPhase', width: '90px', value: o => o.status?.phase, filter: 'select', render: o => cell(o.status?.phase, toneText[phaseTone(o.status?.phase)]) },
  { key: 'cap', label: 'res:colCapacity', width: '70px', align: 'right', value: o => o.spec?.capacity?.storage, sort: 'quantity', filter: 'text', render: o => cell(o.spec?.capacity?.storage, 'font-mono text-xs') },
  // 「这块盘是谁的」= PV 最重要的事实(存储报告 ③-6),紧邻容量/状态; Released 也链得到
  {
    key: 'claim', label: 'sc:colClaim', width: '150px',
    value: o => (o.spec?.claimRef?.name ? `${o.spec.claimRef.namespace ?? ''}/${o.spec.claimRef.name}` : undefined),
    filter: 'text',
    render: o => (o.spec?.claimRef?.name ? <PvClaimCell ns={o.spec.claimRef.namespace ?? ''} name={o.spec.claimRef.name} /> : cell(undefined)),
  },
  { key: 'reclaim', label: 'res:colReclaim', width: '80px', value: o => o.spec?.persistentVolumeReclaimPolicy, filter: 'select', render: o => cell(o.spec?.persistentVolumeReclaimPolicy) },
  { key: 'sc', label: 'res:colStorageClass', width: '130px', value: o => o.spec?.storageClassName, filter: 'text', render: o => cell(o.spec?.storageClassName, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const storageClassCols: Col<StorageClass>[] = [
  {
    // 「默认」= 注解 is-default-class=true(SC_DEFAULT_KEYS 口径)。纯视觉标记:不进
    // 排序/筛选 value;无默认时零噪声。多 SC 同标 true 是合法病态数据,徽章照显不警告。
    key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text',
    render: o => (
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span>
        {isDefaultSc(o) && (
          <Badge variant="secondary" className={cn('h-4 shrink-0 px-1.5 py-0 text-xs font-normal', toneChip.positive)}>
            {t('sc:valDefault')}
          </Badge>
        )}
      </span>
    ),
  },
  { key: 'prov', label: 'res:colProvisioner', width: '180px', value: o => o.provisioner, filter: 'text', render: o => cell(o.provisioner, 'font-mono text-xs') },
  { key: 'reclaim', label: 'res:colReclaim', width: '80px', value: o => o.reclaimPolicy, filter: 'select', render: o => cell(o.reclaimPolicy) },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const nodeCols: Col<Node>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  {
    key: 'status', label: 'res:colStatus', width: '80px',
    value: o => (o.status?.conditions?.find(c => c.type === 'Ready')?.status === 'True' ? 'Ready' : 'NotReady'),
    filter: 'select',
    // #3 两页同红:详情页 NotReady=destructive 徽章,列表同族红走 severityTone→negative
    // (曾为 text-caution 琥珀,把宕机读成「注意点」)。取值含 ready 子串陷阱已由
    // tone.ts NEGATIVE 前置判定修复,tone.test.ts 回归钉死。
    render: o => {
      const s = o.status?.conditions?.find(c => c.type === 'Ready')?.status === 'True' ? 'Ready' : 'NotReady'
      return <span className={toneText[severityTone(s)]}>{s}</span>
    },
  },
  {
    key: 'role', label: 'res:colRole', width: '80px',
    value: o => Object.keys(o.metadata.labels ?? {}).filter(k => k.startsWith('node-role.kubernetes.io/')).map(k => k.split('/')[1]).join(','),
    filter: 'text',
    render: o => cell(Object.keys(o.metadata.labels ?? {}).filter(k => k.startsWith('node-role.kubernetes.io/')).map(k => k.split('/')[1]).join(',')),
  },
  { key: 'ver', label: 'res:colKubelet', width: '90px', value: o => o.status?.nodeInfo?.kubeletVersion, filter: 'text', render: o => cell(o.status?.nodeInfo?.kubeletVersion, 'font-mono text-xs') },
  {
    key: 'cpuUsage', label: 'res:colCpuUsage', width: '60px', align: 'right',
    // 用量来自 metrics-server（Context 注入，ResourceListPage kind=Node 时提供）；不可排序（异步数据混入同步 value 会乱）
    render: o => <NodeUsageCell name={o.metadata.name} usageKey="cpu" capacity={o.status?.capacity?.cpu} cpu />,
  },
  {
    key: 'memUsage', label: 'res:colMemUsage', width: '70px', align: 'right',
    render: o => <NodeUsageCell name={o.metadata.name} usageKey="memory" capacity={o.status?.capacity?.memory} />,
  },
  { key: 'cpu', label: 'res:colCpu', width: '50px', align: 'right', value: o => o.status?.capacity?.cpu, sort: 'quantity', filter: 'text', render: o => cell(o.status?.capacity?.cpu, 'font-mono text-xs') },
  { key: 'mem', label: 'res:colMemory', width: '70px', align: 'right', value: o => o.status?.capacity?.memory, sort: 'quantity', filter: 'text', render: o => cell(o.status?.capacity?.memory, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const namespaceCols: Col<Namespace>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'status', label: 'res:colStatus', width: '80px', value: o => o.status?.phase, filter: 'select', render: o => cell(o.status?.phase) },
  // T2 两列：数据 = 页级 LIST pods/resourcequotas 各一次，经 NsStatsContext 注入
  // （NodeUsageContext 同款通道，ResourceListPage kind=Namespace 时提供）。异步数据
  // 混入同步 value 会乱排序 → 不给 value：不可排序/筛选；未到骨架、失败 '-'，不演 0
  { key: 'pods', label: 'sys:colNsPods', width: '70px', align: 'right', render: o => <NsPodCountCell ns={o.metadata.name} /> },
  { key: 'quota', label: 'sys:colNsQuota', width: '190px', render: o => <NsQuotaCell ns={o.metadata.name} /> },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const configMapCols: Col<ConfigMap>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  // #14:计数列漏斗 text(复选数字零信息);Secret 键数列与本列同键同宽同式
  { key: 'keys', label: 'res:colKeys', width: '60px', align: 'right', value: o => Object.keys(o.data ?? {}).length, filter: 'text', render: o => cell(Object.keys(o.data ?? {}).length, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
// types.ts 的 Secret 窄类型只有 type 字段;键数列要 data,就地扩视图(同 BindingDoc 口径)。
interface SecretDoc extends Secret {
  data?: Record<string, string>
}
const secretCols: Col<SecretDoc>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'type', label: 'res:colType', width: '140px', value: o => o.type ?? 'Opaque', filter: 'select', render: o => cell(o.type ?? 'Opaque', 'font-mono text-xs') },
  // #9 Secret「里面有几个值」上屏:与 CM 键数列同式(Object.keys(data).length),同键同宽
  { key: 'keys', label: 'res:colKeys', width: '60px', align: 'right', value: o => Object.keys(o.data ?? {}).length, filter: 'text', render: o => cell(Object.keys(o.data ?? {}).length, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const hpaCols: Col<HorizontalPodAutoscaler>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'range', label: 'res:colMinMax', width: '70px', value: o => `${o.spec?.minReplicas ?? 0}/${o.spec?.maxReplicas}`, filter: 'text', render: o => cell(`${o.spec?.minReplicas ?? 0}/${o.spec?.maxReplicas}`, 'font-mono text-xs') },
  { key: 'cur', label: 'res:colCurrent', width: '50px', align: 'right', value: o => o.status?.currentReplicas ?? 0, filter: 'select', render: o => cell(o.status?.currentReplicas ?? 0, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const roleCols: Col<Role>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  // #14:规则数=计数列,漏斗 text(CRB/CR 同款)
  { key: 'rules', label: 'res:colRules', width: '60px', align: 'right', value: o => o.rules?.length ?? 0, filter: 'text', render: o => cell(o.rules?.length ?? 0, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
// ClusterRole 列集合与 Role 对齐（同构破口修复：Role 有规则数而 CR 列表曾是裸 name/age，
// 「谁能删 Secret」要 76 行盲翻）；cluster scope 无 ns 列，其余同键同宽。
const clusterRoleCols: Col<Role>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'rules', label: 'res:colRules', width: '60px', align: 'right', value: o => o.rules?.length ?? 0, filter: 'text', render: o => cell(o.rules?.length ?? 0, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
// RB/CRB 同构双列组：roleRef 可点 + subjects 可读（SUBJECTS 列口径全站一份=bindingSubjectsCol）
const roleBindingCols: Col<BindingDoc>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  bindingRoleRefCol(o => o.metadata.namespace ?? ''),
  bindingSubjectsCol,
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const clusterRoleBindingCols: Col<BindingDoc>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  bindingRoleRefCol(() => 'cluster'),
  bindingSubjectsCol,
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
// SA 列表（P2-1）：「绑定」列 = 同 ns 直绑 RB + CRB 聚合（口径与详情权限摘要卡同源）。
// 数据 = 页级 RB/CRB LIST 各一次，经 SaBindingsContext 注入（NsStatsCell 同款通道）；
// 其余列与全站列组同构（name 可筛 + ns select + age 收尾）。
const serviceAccountCols: Col<K8sObject>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  {
    key: 'bindings', label: 'rbac:colBindings', width: '84px',
    render: o => <SaBindingsCell ns={o.metadata.namespace ?? ''} name={o.metadata.name} />,
  },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const pdbCols: Col<PodDisruptionBudget>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  {
    key: 'budget', label: 'res:colBudget', width: '100px',
    value: o => (o.spec?.minAvailable != null ? `min ${o.spec.minAvailable}` : o.spec?.maxUnavailable != null ? `max ${o.spec.maxUnavailable}` : undefined),
    filter: 'text',
    render: o => cell(o.spec?.minAvailable != null ? `min ${o.spec.minAvailable}` : o.spec?.maxUnavailable != null ? `max ${o.spec.maxUnavailable}` : undefined, 'font-mono text-xs'),
  },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const priorityClassCols: Col<PriorityClass>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'value', label: 'res:colPriority', width: '70px', align: 'right', value: o => o.value, filter: 'select', render: o => cell(o.value, 'font-mono text-xs') },
  { key: 'global', label: 'res:colDefault', width: '50px', render: o => (o.globalDefault ? cell(t('res:valYes')) : null) },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]
const runtimeClassCols: Col<RuntimeClass>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'handler', label: 'res:colHandler', width: '140px', value: o => o.handler, filter: 'text', render: o => cell(o.handler, 'font-mono text-xs') },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]

// Quota 列表结构化列（P1-7）：配额的核心事实 hard/used 上屏，行内直读「限额卡着没卡着」。
// 水位口径全站单一事实来源=buildBars（顶栏 chip / NS 列表配额列同源同染色）；
// 数据在对象自身（status.used/hard），零新增请求。排序值取水位百分比（无该维度=不可排）。
/** 行数据就是 ResourceQuota，types.ts 无该窄类型、K8sObject 基类型不带 status：命名视图类型单次读取 */
type QuotaDoc = { status?: { used?: Record<string, string>; hard?: Record<string, string> } }
const quotaBar = (o: K8sObject, metric: 'nsq:metricCpu' | 'nsq:metricMemory') => {
  const doc = o as QuotaDoc
  const st = doc.status
  if (!st?.hard) return undefined
  return buildBars(st.used ?? {}, st.hard).find(b => b.i18nKey === metric)
}
function QuotaBarCell({ b }: { b?: Bar }) {
  // 该配额没管这个维度 = '-' + title 说明（不是失败也不是 0，语义要分得开）
  if (!b) return <span className="text-xs text-muted-foreground" title={t('nsq:colNotManaged')}>-</span>
  return (
    <span
      className="flex items-center gap-1.5"
      title={tf('nsq:metricTitle', { label: t(b.i18nKey), key: b.quotaKey, used: b.usedText, hard: b.hardText, pct: b.pct })}
    >
      <span className="h-1 w-6 shrink-0 overflow-hidden rounded-full bg-muted">
        <span
          className={cn('block h-full rounded-full', b.pct > 95 ? 'bg-destructive' : b.pct > 80 ? 'bg-caution' : 'bg-primary')}
          style={{ width: `${b.shown}%` }}
        />
      </span>
      <span className="font-mono text-xs tabular-nums text-muted-foreground">
        {b.usedText}/{b.hardText}
      </span>
    </span>
  )
}
const quotaCols: Col<K8sObject>[] = [
  { key: 'name', label: 'res:colName', value: o => o.metadata.name, filter: 'text', render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  { key: 'ns', label: 'res:colNs', width: '100px', value: o => o.metadata.namespace, filter: 'select', render: o => cell(o.metadata.namespace, 'text-muted-foreground') },
  { key: 'cpu', label: 'nsq:metricCpu', width: '116px', value: o => quotaBar(o, 'nsq:metricCpu')?.pct, render: o => <QuotaBarCell b={quotaBar(o, 'nsq:metricCpu')} /> },
  { key: 'mem', label: 'nsq:metricMemory', width: '132px', value: o => quotaBar(o, 'nsq:metricMemory')?.pct, render: o => <QuotaBarCell b={quotaBar(o, 'nsq:metricMemory')} /> },
  { key: 'age', label: 'res:colAge', width: '60px', align: 'right', value: o => o.metadata.creationTimestamp, render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') },
]

// ---------- 注册表 ----------

const RESOURCES: (
  | ResourceDef<K8sObject>
  | ResourceDef<Deployment>
  | ResourceDef<StatefulSet>
  | ResourceDef<DaemonSet>
  | ResourceDef<ReplicaSet>
  | ResourceDef<Job>
  | ResourceDef<CronJob>
  | ResourceDef<Service>
  | ResourceDef<Ingress>
  | ResourceDef<NetworkPolicy>
  | ResourceDef<Endpoints>
  | ResourceDef<EndpointSliceDoc>
  | ResourceDef<PvcDoc>
  | ResourceDef<PersistentVolume>
  | ResourceDef<StorageClass>
  | ResourceDef<Node>
  | ResourceDef<Namespace>
  | ResourceDef<ConfigMap>
  | ResourceDef<SecretDoc>
  | ResourceDef<HorizontalPodAutoscaler>
  | ResourceDef<Role>
  | ResourceDef<BindingDoc>
  | ResourceDef<PodDisruptionBudget>
  | ResourceDef<PriorityClass>
  | ResourceDef<RuntimeClass>
)[] = [
  // 工作负载
  { kind: 'Pod', label: 'Pods', group: '', version: 'v1', resource: 'pods', scope: 'namespaced', section: 'workloads', dedicated: 'pods' },
  { kind: 'Deployment', label: 'Deployments', group: 'apps', version: 'v1', resource: 'deployments', scope: 'namespaced', section: 'workloads', columns: deploymentCols },
  { kind: 'StatefulSet', label: 'StatefulSets', group: 'apps', version: 'v1', resource: 'statefulsets', scope: 'namespaced', section: 'workloads', columns: statefulSetCols },
  { kind: 'DaemonSet', label: 'DaemonSets', group: 'apps', version: 'v1', resource: 'daemonsets', scope: 'namespaced', section: 'workloads', columns: daemonSetCols },
  { kind: 'ReplicaSet', label: 'ReplicaSets', group: 'apps', version: 'v1', resource: 'replicasets', scope: 'namespaced', section: 'workloads', columns: replicaSetCols },
  { kind: 'Job', label: 'Jobs', group: 'batch', version: 'v1', resource: 'jobs', scope: 'namespaced', section: 'workloads', columns: jobCols },
  { kind: 'CronJob', label: 'CronJobs', group: 'batch', version: 'v1', resource: 'cronjobs', scope: 'namespaced', section: 'workloads', columns: cronJobCols },
  // 网络
  { kind: 'Service', label: 'Services', group: '', version: 'v1', resource: 'services', scope: 'namespaced', section: 'network', columns: serviceCols },
  { kind: 'Ingress', label: 'Ingresses', group: 'networking.k8s.io', version: 'v1', resource: 'ingresses', scope: 'namespaced', section: 'network', columns: ingressCols },
  { kind: 'NetworkPolicy', label: 'NetworkPolicies', group: 'networking.k8s.io', version: 'v1', resource: 'networkpolicies', scope: 'namespaced', section: 'network', columns: networkPolicyCols },
  { kind: 'Endpoints', label: 'Endpoints', group: '', version: 'v1', resource: 'endpoints', scope: 'namespaced', section: 'network', columns: endpointsCols },
  { kind: 'EndpointSlice', label: 'EndpointSlices', group: 'discovery.k8s.io', version: 'v1', resource: 'endpointslices', scope: 'namespaced', section: 'network', columns: endpointSliceCols },
  // 存储
  { kind: 'PersistentVolumeClaim', label: 'PVCs', group: '', version: 'v1', resource: 'persistentvolumeclaims', scope: 'namespaced', section: 'storage', columns: pvcCols },
  { kind: 'PersistentVolume', label: 'PVs', group: '', version: 'v1', resource: 'persistentvolumes', scope: 'cluster', section: 'storage', columns: pvCols },
  { kind: 'StorageClass', label: 'StorageClasses', group: 'storage.k8s.io', version: 'v1', resource: 'storageclasses', scope: 'cluster', section: 'storage', columns: storageClassCols },
  // 节点
  { kind: 'Node', label: 'Nodes', group: '', version: 'v1', resource: 'nodes', scope: 'cluster', section: 'nodes', dedicatedDetail: 'r/Node/cluster', columns: nodeCols },
  // 配置与权限
  { kind: 'Namespace', label: 'Namespaces', group: '', version: 'v1', resource: 'namespaces', scope: 'cluster', section: 'config', columns: namespaceCols },
  { kind: 'ConfigMap', label: 'ConfigMaps', group: '', version: 'v1', resource: 'configmaps', scope: 'namespaced', section: 'config', columns: configMapCols },
  { kind: 'Secret', label: 'Secrets', group: '', version: 'v1', resource: 'secrets', scope: 'namespaced', section: 'config', columns: secretCols },
  { kind: 'ServiceAccount', label: 'ServiceAccounts', group: '', version: 'v1', resource: 'serviceaccounts', scope: 'namespaced', section: 'config', columns: serviceAccountCols },
  { kind: 'Role', label: 'Roles', group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'roles', scope: 'namespaced', section: 'config', columns: roleCols },
  { kind: 'RoleBinding', label: 'RoleBindings', group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'rolebindings', scope: 'namespaced', section: 'config', columns: roleBindingCols },
  { kind: 'ClusterRole', label: 'ClusterRoles', group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'clusterroles', scope: 'cluster', section: 'config', columns: clusterRoleCols },
  { kind: 'ClusterRoleBinding', label: 'ClusterRoleBindings', group: 'rbac.authorization.k8s.io', version: 'v1', resource: 'clusterrolebindings', scope: 'cluster', section: 'config', columns: clusterRoleBindingCols },
  // 其他
  { kind: 'Event', label: 'Events', group: '', version: 'v1', resource: 'events', scope: 'namespaced', section: 'other', dedicated: 'events' },
  { kind: 'HorizontalPodAutoscaler', label: 'HPAs', group: 'autoscaling', version: 'v2', resource: 'horizontalpodautoscalers', scope: 'namespaced', section: 'other', columns: hpaCols },
  { kind: 'LimitRange', label: 'LimitRanges', group: '', version: 'v1', resource: 'limitranges', scope: 'namespaced', section: 'other' },
  { kind: 'ResourceQuota', label: 'Quotas', group: '', version: 'v1', resource: 'resourcequotas', scope: 'namespaced', section: 'other', columns: quotaCols },
  { kind: 'PodDisruptionBudget', label: 'PDBs', group: 'policy', version: 'v1', resource: 'poddisruptionbudgets', scope: 'namespaced', section: 'other', columns: pdbCols },
  { kind: 'Lease', label: 'Leases', group: 'coordination.k8s.io', version: 'v1', resource: 'leases', scope: 'namespaced', section: 'other' },
  { kind: 'PriorityClass', label: 'PriorityClasses', group: 'scheduling.k8s.io', version: 'v1', resource: 'priorityclasses', scope: 'cluster', section: 'other', columns: priorityClassCols },
  { kind: 'RuntimeClass', label: 'RuntimeClasses', group: 'node.k8s.io', version: 'v1', resource: 'runtimeclasses', scope: 'cluster', section: 'other', columns: runtimeClassCols },
]

export type AnyResourceDef = (typeof RESOURCES)[number]

export const RESOURCE_MAP: Record<string, AnyResourceDef> = Object.fromEntries(
  RESOURCES.map(r => [r.kind, r] as const),
) as Record<string, AnyResourceDef>

/**
 * 侧栏导航图标：按 kind 分配，同族内也不重样（图标语义对齐资源语义，
 * 图标列宽与行内 gap 在 AppLayout 统一；CRD 兜底图标见 AppSidebar）。
 */
const NAV_ICONS: Record<string, LucideIcon> = {
  Pod: Container,
  Deployment: Layers, // 滚动发布的堆叠
  StatefulSet: Anchor, // 稳定标识
  DaemonSet: Radio, // 广播到每个节点
  ReplicaSet: Copy, // 副本
  Job: Timer,
  CronJob: CalendarClock,
  Service: Waypoints,
  Ingress: Globe,
  NetworkPolicy: Shield,
  Endpoints: MapPin, // 后端位置
  EndpointSlice: Network, // 后端地址的分片
  PersistentVolumeClaim: HardDrive,
  PersistentVolume: Database, // 物理卷
  StorageClass: Cylinder,
  Node: Server,
  Namespace: Folder,
  ConfigMap: FileText,
  Secret: Key,
  ServiceAccount: UserRound,
  HorizontalPodAutoscaler: Gauge,
  Role: Lock,
  RoleBinding: Link, // 绑定 = 把主体链到角色
  ClusterRole: LockKeyhole,
  ClusterRoleBinding: Link2,
  Event: Bell,
  LimitRange: SlidersHorizontal,
  ResourceQuota: Scale,
  PodDisruptionBudget: LifeBuoy, // 可用性保护（与 NetworkPolicy 的 Shield 区分）
  Lease: Clock,
  PriorityClass: Flag,
  RuntimeClass: GitBranch,
  // —— 常见 operator CR（CRD 无官方图标字段，按 kind 语义收录；其余 CRD 走 hash 兜底）——
  Certificate: BadgeCheck, // cert-manager
  Issuer: Fingerprint,
  ClusterIssuer: Stamp,
  Prometheus: Activity, // monitoring.coreos.com
  Alertmanager: BellRing,
  ServiceMonitor: Cable,
  Application: Rocket, // argo-cd
  Rollout: GitMerge, // argo-rollouts 渐进发布
  Backup: Archive, // velero
  ExternalSecret: Unlock, // external-secrets：从外部密钥库解锁注入
}

/**
 * CRD 图标库：k8s-dashboard.dev/icon 注解的白名单（键 = lucide 名小写），
 * values 同时是未知 kind 的 hash 兜底池——同一 kind 永远落在同一图标，
 * 避免以前「所有 CRD 一把 Puzzle」的一刀切。
 */
const CRD_ICON_LIBRARY: Record<string, LucideIcon> = {
  aperture: Aperture,
  archive: Archive,
  atom: Atom,
  braces: Braces,
  binary: Binary,
  blocks: Blocks,
  compass: Compass,
  diamond: Diamond,
  disc: Disc3,
  flame: Flame,
  gem: Gem,
  hexagon: Hexagon,
  octagon: Octagon,
  orbit: Orbit,
  pentagon: Pentagon,
  puzzle: Puzzle,
  rocket: Rocket,
  shapes: Shapes,
  stamp: Stamp,
  terminal: Terminal,
  triangle: Triangle,
  unplug: Unplug,
  webhook: Webhook,
  wind: Wind,
}
const CRD_ICON_POOL = Object.values(CRD_ICON_LIBRARY)

/** FNV-1a：kind → 稳定 32bit，跨会话/跨集群同 kind 同图标 */
const fnv1a = (s: string): number => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * 资源图标三层解析：CRD 注解 k8s-dashboard.dev/icon（白名单内）→ kind 内置映射 → kind hash。
 * 与 kindIcon 的区别：永远返回非空，CRD 不再统一 Puzzle。
 */
export function kindIconFor(kindOrDef: string | { kind: string; iconName?: string }): LucideIcon {
  const kind = typeof kindOrDef === 'string' ? kindOrDef : kindOrDef.kind
  const def = typeof kindOrDef === 'string' ? (RESOURCE_MAP[kind] as { iconName?: string } | undefined) : kindOrDef
  const anno = def?.iconName?.trim().toLowerCase()
  // F31-P2:白名单机制本体就是这两张表——原型成员(注解值 'Constructor'/kind '__proto__')
  // 命中的是 Object/Object.prototype,非组件被当 <Icon/> 渲染=侧栏整组崩(同 F30 三连纪律)
  if (anno && Object.hasOwn(CRD_ICON_LIBRARY, anno)) return CRD_ICON_LIBRARY[anno]
  return Object.hasOwn(NAV_ICONS, kind)
    ? NAV_ICONS[kind]
    : CRD_ICON_POOL[fnv1a(kind) % CRD_ICON_POOL.length]
}

/**
 * 列定义（未定义 kind 用默认列：名称 + ns + age）。
 * kind 由注册表定死，行数据就是该 kind 的窄类型；此处是唯一的不受检转换点，
 * 列表页拿到的 Col<K8sObject> 直接可渲染。
 */
export function colsFor(d: AnyResourceDef): Col<K8sObject>[] {
  if (d.columns && d.columns.length > 0) return d.columns as unknown as Col<K8sObject>[]
  const cols: Col<K8sObject>[] = [
    { key: 'name', label: d.label, render: o => <span className="min-w-0 truncate font-medium" title={o.metadata.name}>{o.metadata.name}</span> },
  ]
  if (d.scope === 'namespaced') {
    cols.push({ key: 'ns', label: 'res:colNs', width: '100px', render: o => cell(o.metadata.namespace, 'text-muted-foreground') })
  }
  // CRD printer columns 在 age 之前插入（kubectl 顺序：自定义列在前、Age 收尾）
  if (d.printer?.length) cols.push(...(d.printer as unknown as Col<K8sObject>[]))
  cols.push({ key: 'age', label: 'res:colAge', width: '60px', align: 'right', render: o => cell(age(o.metadata.creationTimestamp), 'text-xs text-muted-foreground') })
  return cols
}

// ---------- 路径 ----------

export function apiBase(d: Pick<ResourceDef, 'group'>): string {
  return d.group ? `apis/${d.group}` : 'api'
}

/** 列表路径。ns 省略 = 全部命名空间（namespaced kind）。
 *  F15-P2:ns/name 一律段级 encodeURIComponent——react-router useParams 对路由段
 *  decodeURIComponent,深链 `x%2F..%2F..` 裸拼后经 WHATWG URL 归一,「Deployment
 *  详情」可实际 GET/DELETE 到归一后的任意资源(跨 ns Secret 读取/删错目标);
 *  k8s 合法名(RFC1123)编码为 no-op,不影响真实请求。 */
export function listPath(d: Pick<ResourceDef, 'group' | 'version' | 'resource' | 'scope'>, ns?: string): string {
  if (d.scope === 'cluster') return `/${apiBase(d)}/${d.version}/${d.resource}`
  return ns ? `/${apiBase(d)}/${d.version}/namespaces/${encodeURIComponent(ns)}/${d.resource}` : `/${apiBase(d)}/${d.version}/${d.resource}`
}

/** 单对象路径。cluster scope 忽略 ns（传 'cluster'）。编码口径同 listPath。 */
export function itemPath(d: Pick<ResourceDef, 'group' | 'version' | 'resource' | 'scope'>, ns: string, name: string): string {
  const e = encodeURIComponent
  return d.scope === 'cluster'
    ? `/${apiBase(d)}/${d.version}/${d.resource}/${e(name)}`
    : `/${apiBase(d)}/${d.version}/namespaces/${e(ns)}/${d.resource}/${e(name)}`
}

/** 路由：列表 */
export function listRoute(d: Pick<ResourceDef, 'kind' | 'scope'>, cluster: string, ns?: string): string {
  // 段值统一 encode：集群名可含空格（动态集群用户随意起名），不编码会把路由切散
  const c = encodeURIComponent(cluster)
  if (d.scope === 'cluster') return `/c/${c}/r/${d.kind}`
  return ns ? `/c/${c}/r/${d.kind}/${encodeURIComponent(ns)}` : `/c/${c}/r/${d.kind}`
}

/** 路由：详情。cluster scope 用 'cluster' 占位段；dedicatedDetail 优先（如 Node）。 */
export function detailRoute(
  d: Pick<ResourceDef, 'kind' | 'scope' | 'dedicatedDetail'>,
  cluster: string,
  ns: string,
  name: string,
): string {
  if (d.dedicatedDetail) return `/c/${encodeURIComponent(cluster)}/${d.dedicatedDetail}/${encodeURIComponent(name)}`
  const c = encodeURIComponent(cluster)
  const n = encodeURIComponent(name)
  return d.scope === 'cluster'
    ? `/c/${c}/r/${d.kind}/cluster/${n}`
    : `/c/${c}/r/${d.kind}/${encodeURIComponent(ns)}/${n}`
}

/** 侧栏分组 */
export const NAV_SECTIONS: { section: NavSection; label: string }[] = [
  { section: 'workloads', label: 'res:sectionWorkloads' },
  { section: 'network', label: 'res:sectionNetwork' },
  { section: 'storage', label: 'res:sectionStorage' },
  { section: 'nodes', label: 'res:sectionNodes' },
  { section: 'config', label: 'res:sectionConfig' },
  { section: 'other', label: 'res:sectionOther' },
]

export function sectionItems(section: NavSection): AnyResourceDef[] {
  return RESOURCES.filter(r => r.section === section)
}

/** 详情页概览用 */
export function fmtCreated(o: K8sObject): string {
  return fmtTime(o.metadata.creationTimestamp)
}

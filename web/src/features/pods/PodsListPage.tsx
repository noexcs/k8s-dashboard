import { FileSearch, Loader2, ScrollText, Search, SearchX, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ColumnFiltersState } from '@tanstack/react-table'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { deleteObject, podsPath } from '@/api/client'
import { toast } from 'sonner'
import type { Pod, WatchEvent } from '@/api/types'
import { usePermissions, deniedReason, type PermissionCheck } from '@/hooks/usePermissions'
import { usePodMetrics } from '@/hooks/useMetrics'
import { useWatch } from '@/hooks/useWatch'
import { age, fmtBytes, fmtCpu, parseQty, podHealth } from '@/lib/format'
import { toneDot } from '@/lib/tone'
import { cn } from '@/lib/utils'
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
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { NamespaceFilter } from '@/components/NamespaceFilter'
import { ExportButton } from '@/features/resources/ExportButton'
import { ResourceDataTable } from '@/components/ResourceDataTable'
import { rowOpsCol } from '@/components/RowOps'
import { askAi } from '@/features/ai/askBus'
import { detailRoute, RESOURCE_MAP, type Col } from '@/resources/registry'
import { tf, useT } from '@/i18n'

/** 容器重启总数 */
function restartCount(p: Pod): number {
  return (p.status.containerStatuses ?? []).reduce((n, c) => n + c.restartCount, 0)
}

export function PodsListPage() {
  const t = useT()
  const { cluster, ns } = useParams()
  const navigate = useNavigate()
  const allNs = ns === undefined
  const path = allNs ? '/api/v1/pods' : podsPath(ns!)
  // 搜索 ?q=：与通用列表页同款——输入框值走本地 state（URL 派生值做受控值时快速键入会
  // 被 replace 导航回环抢跑丢字符），300ms 防抖 replace 写回 URL；lastQ 守卫下前进后退
  // 等外部 URL 变化照常回填。刷新/分享首屏按 URL 过滤。
  const [searchParams, setSearchParams] = useSearchParams()
  const [filter, setFilterState] = useState(() => searchParams.get('q') ?? '')
  const lastQ = useRef(searchParams.get('q') ?? '')
  useEffect(() => {
    const q = searchParams.get('q') ?? ''
    if (q === lastQ.current) return
    lastQ.current = q
    setFilterState(q)
  }, [searchParams])
  useEffect(() => {
    const q = searchParams.get('q') ?? ''
    if (filter === q) return
    const id = setTimeout(() => setSearchParams(s => { if (filter) s.set('q', filter); else s.delete('q'); return s }, { replace: true }), 300)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter])
  const setFilter = (v: string) => {
    lastQ.current = v
    setFilterState(v)
    // 清空即时洗 URL（通用列表页同修）：清词是明确意图，不该吃 300ms 防抖——
    // 窗口内刷新旧词复活（X 钮清了、?q= 还挂在地址栏）。delete 只动 q，其余参数保留
    if (v === '') setSearchParams(s => { s.delete('q'); return s }, { replace: true })
  }
  // ?status=：状态列筛选纳入 URL（?q/?p 同款原语：URL 单一来源、replace 写入不污染历史、
  // lastX 守卫让前进后退照常回填、刷新/分享首屏即已过滤）。总览 KPI 卡 Failed 段 1 击直达
  // 落地即此参数；此后列漏斗勾选/清空与本参数双向同步，表上永不出现「看不见的过滤」。
  const [colFilters, setColFilters] = useState<ColumnFiltersState>(() => {
    const s = searchParams.get('status')
    return s ? [{ id: 'status', value: s.split(',').filter(Boolean) }] : []
  })
  const lastStatus = useRef(searchParams.get('status') ?? '')
  useEffect(() => {
    const cur = searchParams.get('status') ?? ''
    if (cur === lastStatus.current) return
    lastStatus.current = cur
    setColFilters(prev => {
      const rest = prev.filter(f => f.id !== 'status')
      const value = cur.split(',').filter(Boolean)
      return value.length ? [...rest, { id: 'status', value }] : rest
    })
  }, [searchParams])
  useEffect(() => {
    const value = (colFilters.find(f => f.id === 'status')?.value as string[] | undefined) ?? []
    const want = value.join(',')
    if (want === lastStatus.current) return
    lastStatus.current = want
    setSearchParams(s => { if (want) s.set('status', want); else s.delete('status'); return s }, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colFilters])
  // ns 单一来源=路由参数（通用列表页同式）：选择器只 navigate 到带 ns 的 Pods 列表路由
  //（watch 随之按该 ns 收敛），页面不再存第二份页内 ns；带 ns 时选择器即换 ns/回全部出口
  const pickNs = (next: string | null) =>
    navigate(next ? `/c/${encodeURIComponent(cluster ?? '')}/ns/${encodeURIComponent(next ?? '')}/pods` : `/c/${encodeURIComponent(cluster ?? '')}/pods`)
  // 失效深链落地提示（App.tsx 通配符重定向时拼 ?lost=1）：本页就是通配符的落地页，
  // 不接这个参数用户只会看到地址被悄悄换掉。关闭即去参
  const lost = searchParams.get('lost') === '1'
  const dismissLost = () => {
    const next = new URLSearchParams(searchParams)
    next.delete('lost')
    setSearchParams(next, { replace: true })
  }
  // Pod 详情路由：名称格链接（键盘/Cmd-点）与行点击共用
  const podHref = (p: Pod) => `/c/${encodeURIComponent(cluster! ?? '')}/ns/${encodeURIComponent(p.metadata.namespace ?? '')}/pods/${encodeURIComponent(p.metadata.name)}`

  // 行级删除：与详情页/通用详情同一套原语（deleteObject + 确认框 + toast），全页一个对话框实例
  const checks = useMemo<PermissionCheck[]>(
    () => [{ verb: 'delete', group: '', version: 'v1', resource: 'pods', namespace: allNs ? undefined : ns }],
    [allNs, ns],
  )
  const { can } = usePermissions(cluster!, checks)
  const canDelete = can(checks[0])
  const [delPod, setDelPod] = useState<Pod | null>(null)
  const [deleting, setDeleting] = useState(false)
  const delOwner = delPod?.metadata.ownerReferences?.[0]
  const doDelete = useCallback(async () => {
    if (!delPod) return
    setDeleting(true)
    try {
      await deleteObject(cluster!, `${podsPath(delPod.metadata.namespace ?? 'default')}/${delPod.metadata.name}`, 'UI 删除 Pod')
      toast.success(tf('res:deleted', { kind: 'Pod', name: delPod.metadata.name }))
      setDelPod(null)
    } catch (e) {
      toast.error(tf('res:deleteFailed', { msg: e instanceof Error ? e.message : String(e) }))
    } finally {
      setDeleting(false)
    }
  }, [cluster, delPod])
  // 批量删除（high#3：Failed/Ended 积压只能逐删）：接 ResourceListPage 同一套原语——
  // 行选择 → 工具条 → 确认框快照目标 → 串行删除 + 进度（k8s 无批量端点）。
  // SSAR 门复用行删的 checks[0]（pods/delete），无权限时选择不接线（选择框整个不出，
  // 同 ResourceDataTable 对无消费者选择列的摘除口径）
  const [selected, setSelected] = useState<Pod[]>([])
  // 导出用：列筛选后的行对象由表格在渲染期写入（列筛选状态在 ResourceDataTable 内部，
  // 用 ref 而非 state 回传，避免「新数组 → setState → 新数组」渲染死循环）
  const filteredRowsRef = useRef<Pod[] | null>(null)
  // 高#1：执行集在点击时刻从表格 filteredSelected 快照现取——勾选 Failed 再筛成
  // Running 时，隐藏勾选绝不进删除集（selected state 只做工具条展示计数）
  const selectedRowsRef = useRef<Pod[] | null>(null)
  const [bulkTargets, setBulkTargets] = useState<Pod[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkDone, setBulkDone] = useState(0)
  const runBulkDelete = async () => {
    const targets = bulkTargets
    setBulkBusy(true)
    setBulkDone(0)
    let failed = 0
    for (const p of targets) {
      try {
        await deleteObject(cluster!, `${podsPath(p.metadata.namespace ?? 'default')}/${p.metadata.name}`, '批量删除（Pods 列表页）')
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

  // watch 变更高亮：uid → 到期时间戳
  const highlight = useRef(new Map<string, number>())
  const [, bump] = useState(0)

  const onEvent = (ev: WatchEvent<Pod>) => {
    const uid = ev.object.metadata?.uid
    if (!uid) return
    highlight.current.set(uid, Date.now() + 1500)
    bump(t => t + 1)
  }

  // forbidden 必须消费（F2Web P2，同 EventsPage）：有 list 无 watch 时 watch 被 403 停重连，
  // 不显示停更标记则静止的「同步于」伪装活数据
  const { items, lastSync, reconnecting, forbidden, error } = useWatch<Pod>({
    cluster: cluster!,
    path,
    onEvent,
  })

  // metrics-server 用量：`${ns}/${name}` → 各容器 usage 求和（kubectl top pods 口径）
  const podMetrics = usePodMetrics(cluster!, ns)
  const usageMap = useMemo(() => {
    const m = new Map<string, { cpu: number; mem: number }>()
    for (const it of podMetrics.data ?? []) {
      let cpu = 0
      let mem = 0
      for (const c of it.containers ?? []) {
        cpu += parseQty(c.usage?.cpu) ?? 0
        mem += parseQty(c.usage?.memory) ?? 0
      }
      m.set(`${it.metadata.namespace}/${it.metadata.name}`, { cpu, mem })
    }
    return m
  }, [podMetrics.data])

  // 数据变化后清理：已删除 pod 的 uid 与已过期的高亮不再累积
  useEffect(() => {
    const now = Date.now()
    const present = new Set(items.map(p => p.metadata.uid))
    for (const [uid, expires] of highlight.current) {
      if (!present.has(uid) || expires <= now) highlight.current.delete(uid)
    }
  }, [items])

  const filtered = useMemo(() => {
    return items.filter(p => !filter || p.metadata.name.toLowerCase().includes(filter.toLowerCase()))
  }, [items, filter])

  // 列定义（注册表 Col 形态，ResourceDataTable 消费）：全部命名空间多一列「命名空间」
  const cols = useMemo<Col<Pod>[]>(() => {
    const cs: Col<Pod>[] = [
      {
        key: 'status', label: 'pods:colStatus', width: '104px',
        value: p => podHealth(p).label, filter: 'select',
        render: p => {
          const h = podHealth(p)
          // high#3 配色口径：Failed 是终态清理积压（demo 集群 47 个），满屏 negative 红点
          // 会把进行中的真事故淹没——与 Released PV「待清理」同族退 caution；
          // Succeeded 中性、崩溃中（CrashLoop 等）维持原 severity 口径不动
          const dot = p.status.phase === 'Failed' ? toneDot.caution : h.dot
          return (
            <span className="flex items-center gap-1.5 truncate">
              <span className={cn('size-2 shrink-0 rounded-full', dot)} />
              <span className="truncate">{h.label}</span>
            </span>
          )
        },
      },
      {
        key: 'name', label: 'pods:colName',
        value: p => p.metadata.name, filter: 'text',
        render: p => {
          const owner = p.metadata.ownerReferences?.[0]
          return (
            <span className="truncate font-mono text-[13px]" title={p.metadata.name}>
              {p.metadata.name}
              {owner && <span className="ml-1.5 font-sans text-xs text-muted-foreground">{owner.kind}/{owner.name}</span>}
            </span>
          )
        },
      },
    ]
    if (allNs) {
      cs.push({
        key: 'ns', label: 'pods:colNamespace', width: '100px',
        value: p => p.metadata.namespace, filter: 'select',
        render: p => <span className="truncate text-muted-foreground">{p.metadata.namespace}</span>,
      })
    }
    cs.push(
      {
        // 审计⑭：重启数是开放数值，select 漏斗退化成数字瀑布；改子串输入（名称列同形态）
        key: 'restarts', label: 'pods:colRestarts', width: '60px', align: 'right',
        value: p => restartCount(p), filter: 'text',
        render: p => {
          const n = restartCount(p)
          return <span className={cn('font-mono text-[13px]', n > 0 && 'text-caution')}>{n}</span>
        },
      },
      {
        key: 'ready', label: 'pods:colReady', width: '70px',
        render: p => {
          const cs2 = p.status.containerStatuses ?? []
          const ready = cs2.filter(c => c.ready).length
          // 终态（Succeeded/Failed）的 0/N 是完成不是卡住；active 全不 ready 才是红
          const phase = p.status.phase
          const cls = phase === 'Succeeded' || phase === 'Failed' || cs2.length === 0
            ? 'text-muted-foreground'
            : ready === 0
              ? 'text-negative'
              : ready < cs2.length
                ? 'text-caution'
                : 'text-positive'
          return <span className={cn('text-[13px] tabular-nums', cls)}>{ready}/{cs2.length}</span>
        },
      },
      {
        key: 'usage', label: 'res:colUsage', width: '104px', align: 'right',
        // N2：按内存字节数可排序；无指标按 0 参与排序（降序=真顶用量的排最前、
        // 无指标的沉底，cell 仍显 '-'），单元格显示不受 value 影响；
        // 表头 tooltip 交代「3m · 39.2Mi」是什么口径（ResourceDataTable 消费 col.tip）
        value: p => usageMap.get(`${p.metadata.namespace}/${p.metadata.name}`)?.mem ?? 0,
        tip: 'res:usageTip',
        render: p => {
          const u = usageMap.get(`${p.metadata.namespace}/${p.metadata.name}`)
          // 组合两值一列,窄屏省一列宽;metrics-server 无数据 → '-'
          return u ? (
            <span className="whitespace-nowrap font-mono text-xs tabular-nums">
              {fmtCpu(u.cpu)} <span className="text-muted-foreground">·</span> {fmtBytes(u.mem)}
            </span>
          ) : (
            <span className="text-muted-foreground">-</span>
          )
        },
      },
      {
        key: 'node', label: 'pods:colNode',
        value: p => p.spec.nodeName, filter: 'text',
        // 审计 P2-1：节点列纯文本是列表页唯一断掉的跨域动线（详情早已有链）。
        // EpsServiceCell 同款行内链（列内链 stopPropagation 不吃行点击）；未调度真·无节点 '-'
        render: p =>
          p.spec.nodeName ? (
            <Link
              to={detailRoute(RESOURCE_MAP.Node!, cluster!, 'cluster', p.spec.nodeName)}
              onClick={e => e.stopPropagation()}
              title={p.spec.nodeName}
              className="block min-w-0 truncate rounded font-mono text-xs hover:underline"
            >
              {p.spec.nodeName}
            </Link>
          ) : (
            <span className="text-muted-foreground">-</span>
          ),
      },
      {
        key: 'age', label: 'res:colAge', width: '80px', align: 'right',
        value: p => p.metadata.creationTimestamp,
        render: p => <span className="font-mono text-xs text-muted-foreground">{age(p.metadata.creationTimestamp)}</span>,
      },
      // 行级「操作」列：全站 RowOps 基元（形态/宽 44px/菜单规约唯一来源），本页只声明操作项集合
      rowOpsCol<Pod>(p => [
        { key: 'detail', label: t('res:menuDetail'), icon: <FileSearch className="size-3.5" />, onSelect: () => navigate(podHref(p)) },
        { key: 'logs', label: t('pods:tabLogs'), icon: <ScrollText className="size-3.5" />, onSelect: () => navigate(`${podHref(p)}?tab=logs`) },
        { key: 'delete', label: t('res:delete'), icon: <Trash2 className="size-3.5" />, danger: true, allowed: canDelete, reason: deniedReason(checks[0]), onSelect: () => setDelPod(p) },
      ]),
    )
    return cs
  }, [allNs, usageMap, canDelete])
  // 表头计数：列筛选生效后的行数（ResourceDataTable 回传）
  const [filteredCount, setFilteredCount] = useState<number | null>(null)
  // Failed 计数徽章（high#3）：积压可见 + 一键把状态筛选收到 Failed（?status= 双向同步
  // 既有原语，总览 KPI 卡同款直达）。只数已同步数据（lastSync 前不出数——诚实原则，
  // 不拿 0 冒充「没有 Failed」）；0 个 = 健康，警示不空转
  const failedCount = useMemo(() => items.filter(p => p.status.phase === 'Failed').length, [items])
  const statusFilterValue = (colFilters.find(f => f.id === 'status')?.value as string[] | undefined) ?? []
  const onlyFailedFilter = statusFilterValue.length === 1 && statusFilterValue[0] === 'Failed'
  const toggleFailedFilter = () =>
    setColFilters(prev => {
      const rest = prev.filter(f => f.id !== 'status')
      return onlyFailedFilter ? rest : [...rest, { id: 'status', value: ['Failed'] }]
    })

  if (error && items.length === 0) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive">
        {tf('pods:loadFailed', { error })}
      </div>
    )
  }

  return (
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
      {/* 窄屏：筛选/搜索整组换到第二行（w-full），避免标题元信息被挤成竖排 */}
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h1 className="text-lg font-medium">Pods</h1>
          {/* 元信息与通用列表页同构：一段式「范围 · 数 · 同步于」，同字号同 tabular */}
          <span className="whitespace-nowrap text-[13px] tabular-nums text-muted-foreground">
            {allNs ? t('pods:allNamespaces') : tf('pods:namespaceFilter', { ns: ns! })} ·{' '}
            {/* 表格被空态替换后不再回传计数，旧值停在最后一帧 → 搜空时按 0 显示，
                否则「12」配「无匹配结果」自相矛盾（通用列表页同款守卫） */}
            {filtered.length === 0 ? 0 : filteredCount ?? filtered.length}
            {' · '}
            {lastSync != null && tf('pods:syncedAt', { time: new Date(lastSync).toLocaleTimeString('zh-CN', { hour12: false }) })}
          </span>
          {reconnecting && (
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-caution">
              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-caution" />
              {t('pods:reconnecting')}
            </span>
          )}
          {forbidden && !reconnecting && <span className="whitespace-nowrap text-xs text-muted-foreground">{t('sys:watchStopped')}</span>}
          {lastSync != null && failedCount > 0 && (
            <button
              type="button"
              onClick={toggleFailedFilter}
              aria-pressed={onlyFailedFilter}
              title={tf('res:failedChipTip', { n: failedCount })}
              className={cn(
                'rounded-md border border-caution/40 px-2 py-0.5 text-xs tabular-nums text-caution hover:bg-caution/10',
                onlyFailedFilter && 'bg-caution/10',
              )}
            >
              Failed {failedCount}
            </button>
          )}
        </div>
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
          {/* 导出选中集与批量删除同源（高#1）：点击时刻取 filteredSelected 快照，
              被列筛选隐藏的勾选行不会混进导出；全量导出同理取 filteredRowsRef 快照
              （中#3：不勾选时导出的必须与表头计数同口径=列筛选后的行集） */}
          <ExportButton items={() => filteredRowsRef.current ?? filtered} def={RESOURCE_MAP.Pod} cluster={cluster!} ns={ns} selected={() => selectedRowsRef.current ?? []} />
          {/* 带 ns 时同样显示：它是在 ns 之间/回全部命名空间切换的出口（通用列表页同式） */}
          <NamespaceFilter cluster={cluster!} value={ns ?? null} onChange={pickNs} />
          <div className="relative min-w-0 flex-1 @sm/main:w-56 @sm/main:flex-none">
            <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filter}
              onChange={e => setFilter(e.target.value)}
              placeholder={t('pods:filterNamePlaceholder')}
              title={t('res:filterNameTip')}
              className={cn('w-full pl-8', filter && 'pr-7')}
            />
            {filter && (
              <button
                type="button"
                aria-label={tf('res:clearFilter')}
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
        {/* 已同步但 0 Pod 是正常空态：骨架只在「还没同步过且无错」时显示（同 ResourceListPage 口径） */}
        {items.length === 0 && !error && lastSync == null ? (
          <div className="space-y-2 rounded-lg border bg-card p-3 motion-safe:transition-opacity motion-safe:duration-100">
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-11/12" />
            <Skeleton className="h-5 w-5/6" />
            <Skeleton className="h-5 w-2/3" />
          </div>
        ) : filter && filtered.length === 0 ? (
          // 审计⑤：搜索零命中 ≠「暂无数据」——行明明在库里，只是不含这个词；
          // 上 SearchX 无匹配空态（通用列表页同款文案），不落表格的「暂无数据」谎报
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
          <ResourceDataTable
            columns={cols}
            rows={filtered}
            rowKey={p => p.metadata.uid}
            onRowClick={p => navigate(podHref(p))}
            nameHref={podHref}
            getRowClassName={p => ((highlight.current.get(p.metadata.uid) ?? 0) > Date.now() ? 'bg-accent' : undefined)}
            onFilteredCount={setFilteredCount}
            filteredRowsRef={filteredRowsRef}
            selectedRowsRef={selectedRowsRef}
            // 选中集唯一消费者是批量删除：无 pods/delete 权限时不接线（选择框整个不出）
            onSelectionChange={canDelete ? setSelected : undefined}
            columnFilters={colFilters}
            onColumnFiltersChange={setColFilters}
            askRow={p => askAi(tf('ai:askDiagnoseRow', { kind: 'Pod', ns: p.metadata.namespace ?? '-', name: p.metadata.name }))}
          />
        )}
      </div>

      {/* 行级删除确认：形态同通用详情页；文案按有无控制器属主分岔（有属主→说明会重建，裸 Pod→明确不会） */}
      <AlertDialog open={delPod != null} onOpenChange={o => { if (!o && !deleting) setDelPod(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="whitespace-nowrap">{tf('res:deleteTitle', { name: delPod?.metadata.name ?? '' })}</AlertDialogTitle>
            <AlertDialogDescription>
              {delOwner
                ? tf('pods:deleteDescOwner', { name: delPod?.metadata.name ?? '', owner: `${delOwner.kind}/${delOwner.name}` })
                : tf('pods:deleteDescBare', { name: delPod?.metadata.name ?? '' })}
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

      {/* 批量删除确认（形态同通用列表页）：进度条 + 「已删 x/N」；带控制器属主时预告
          「删了会按模板重建」——否则新手会以为清理不掉 */}
      <AlertDialog open={bulkOpen} onOpenChange={v => !bulkBusy && setBulkOpen(v)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tf('res:bulkDeleteTitle', { kind: 'Pods', n: bulkTargets.length })}</AlertDialogTitle>
            <AlertDialogDescription>
              {tf('res:bulkDeleteDesc', {
                n: bulkTargets.length,
                names: bulkTargets.slice(0, 5).map(p => p.metadata.name).join(', ') + (bulkTargets.length > 5 ? '…' : ''),
              })}
              {bulkTargets.some(p => p.metadata.ownerReferences?.[0]) && (
                <span className="mt-1.5 block text-caution">{t('res:bulkDeletePodsOwnerNote')}</span>
              )}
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
    </div>
  )
}

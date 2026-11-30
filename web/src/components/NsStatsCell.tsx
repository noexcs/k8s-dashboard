// NS 列表统计列单元（报告 T2/P0-3）：「Pod 数（ready/total）」与「配额水位」两列的
// 页级数据 + Context + 单元格渲染。registry 列定义是纯函数拿不到页面数据——
// ResourceListPage（kind=Namespace）页级各做一次 LIST pods / resourcequotas，经
// NsStatsContext 注入（与 UsageCell 的 NodeUsageContext 同款通道，勿逐行发请求）。
// 三态诚实：数据未到 → Skeleton；查询失败 → '-'（不造 0，失败不是空）；数据到手 →
// 真实计数（ns 在聚合 Map 里缺席 = 真 0，照实显示）。无 ResourceQuota 的 ns 配额列
// 显示 '-'，不加噪（顶栏 chip 的「无配额」文案是头部场景，行内不铺字）。
import { createContext, useContext, useMemo } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { list } from '@/api/client'
import type { Pod } from '@/api/types'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'
import { buildBars, type Quota } from '@/components/NsQuotaChip'

export interface NsPodStat {
  ready: number
  total: number
}

/** 页级聚合状态。Map=null 表示数据未到；*Failed=查询失败（403/网络），单元格渲染 '-' */
export interface NsStatsValue {
  /** ns → Pod 计数；单页 LIST /api/v1/pods 前端 reduce */
  pods: Map<string, NsPodStat> | null
  podsFailed: boolean
  /** ns → 该 ns 首个 ResourceQuota（口径同 NsQuotaChip：一 ns 通常仅一个，多余不展示） */
  quotas: Map<string, Quota> | null
  quotasFailed: boolean
}

export const NsStatsContext = createContext<NsStatsValue | null>(null)

/**
 * Pod 就绪口径（与 Pods 列表染色判定同源）：Succeeded 完成即就绪；Running 要求全部
 * containerStatuses 就绪；Pending/Failed/Unknown 不就绪。
 */
function podReady(p: Pod): boolean {
  if (p.status.phase === 'Succeeded') return true
  if (p.status.phase !== 'Running') return false
  const cs = p.status.containerStatuses ?? []
  return cs.length > 0 && cs.every(c => c.ready)
}

/**
 * NS 列表页级统计（仅 kind=Namespace 启用）：pods 与 resourcequotas 各一页 LIST 完成
 * （单页可完成：demo 集群量级一次 GET，无翻页循环），30s 轮询自更新，节奏同 metrics/
 * Dashboard。RBAC 拒绝/网络失败 → isError → 该列全 '-'，不演 0 不刷屏报错。
 */
export function useNsStats(cluster: string, enabled: boolean): NsStatsValue {
  const podsQ = useQuery({
    queryKey: ['ns-stats', 'pods', cluster],
    // 边界类型沿用仓库对 /api/v1/pods 的既有窄类型（DashboardPage 同源）
    queryFn: () => list<Pod>(cluster, '/api/v1/pods'),
    enabled: enabled && !!cluster,
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  })
  const quotasQ = useQuery({
    queryKey: ['ns-stats', 'quotas', cluster],
    queryFn: () => list<Quota>(cluster, '/api/v1/resourcequotas'),
    enabled: enabled && !!cluster,
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  })
  const pods = useMemo(() => {
    if (!podsQ.data) return null
    const m = new Map<string, NsPodStat>()
    for (const p of podsQ.data.items) {
      const ns = p.metadata.namespace
      if (!ns) continue
      const s = m.get(ns) ?? { ready: 0, total: 0 }
      s.total += 1
      if (podReady(p)) s.ready += 1
      m.set(ns, s)
    }
    return m
  }, [podsQ.data])
  const quotas = useMemo(() => {
    if (!quotasQ.data) return null
    const m = new Map<string, Quota>()
    for (const q of quotasQ.data.items) {
      if (q.metadata.namespace && !m.has(q.metadata.namespace)) m.set(q.metadata.namespace, q)
    }
    return m
  }, [quotasQ.data])
  return useMemo(
    () => ({ pods, podsFailed: podsQ.isError, quotas, quotasFailed: quotasQ.isError }),
    [pods, podsQ.isError, quotas, quotasQ.isError],
  )
}

/** Pod 数列：ready/total mono 数字；全就绪灰字、有不就绪才 caution（只在确实异常时染色） */
export function NsPodCountCell({ ns }: { ns: string }) {
  const s = useContext(NsStatsContext)
  if (!s || s.podsFailed) return <span className="text-muted-foreground" title={t('sys:nsStatsFailed')}>-</span>
  if (!s.pods) return <Skeleton className="h-3 w-9 rounded-sm" aria-label={t('sys:loading')} />
  const v = s.pods.get(ns) ?? { ready: 0, total: 0 }
  return (
    <span
      className={cn(
        'font-mono text-xs tabular-nums',
        v.total > 0 && v.ready < v.total ? 'text-caution' : 'text-muted-foreground',
      )}
      title={t('sys:nsPodsTip')}
    >
      {v.ready}/{v.total}
    </span>
  )
}

/** 配额水位列：CPU/内存迷你 bar + used/hard（顶栏 chip 同源 buildBars、同款染色）；点击进该 ns 的 Quotas 列表 */
export function NsQuotaCell({ ns }: { ns: string }) {
  const { cluster } = useParams()
  const s = useContext(NsStatsContext)
  if (!s || s.quotasFailed) return <span className="text-muted-foreground" title={t('sys:nsStatsFailed')}>-</span>
  if (!s.quotas) return <Skeleton className="h-3 w-24 rounded-sm" aria-label={t('sys:loading')} />
  const q = s.quotas.get(ns)
  // 行内紧凑水位只画 CPU/内存：Pod 数已在相邻列，同一行不重复（chip 三 bar 是头部不同空间语境）
  const bars =
    q?.status?.used && q?.status?.hard
      ? buildBars(q.status.used, q.status.hard).filter(b => b.i18nKey !== 'nsq:metricPods')
      : []
  if (bars.length === 0)
    return (
      <span className="text-muted-foreground" title={tf('nsq:noQuotaTitle', { ns })}>
        -
      </span>
    )
  return (
    <Link
      to={`/c/${encodeURIComponent(cluster ?? '')}/r/ResourceQuota/${encodeURIComponent(ns)}`}
      onClick={e => e.stopPropagation()}
      className="-mx-1 flex min-w-0 items-center gap-2 rounded px-1 transition-colors hover:bg-accent"
      title={tf('nsq:chipTitle', { ns })}
    >
      {bars.map(b => (
        <span
          key={b.quotaKey}
          className="flex items-center gap-1"
          title={tf('nsq:metricTitle', {
            label: t(b.i18nKey),
            key: b.quotaKey,
            used: b.usedText,
            hard: b.hardText,
            pct: b.pct,
          })}
        >
          <span className="text-xs text-muted-foreground">{t(b.i18nKey)}</span>
          <span className="h-1 w-6 shrink-0 overflow-hidden rounded-full bg-muted">
            <span
              className={cn(
                'block h-full rounded-full',
                b.pct > 95 ? 'bg-destructive' : b.pct > 80 ? 'bg-caution' : 'bg-primary',
              )}
              style={{ width: `${b.shown}%` }}
            />
          </span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {b.usedText}/{b.hardText}
          </span>
        </span>
      ))}
    </Link>
  )
}

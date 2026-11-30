// metrics-server 用量单元格：CPU/内存实时用量列的统一渲染（Node/Pod 列表、Node 详情表共用）。
// 无 metrics-server / 该对象无数据 → '-'；带 capacity 且 ≥90% → amber 高亮（热点一眼可见）。
// metrics 拉取失败时调用方传 reason → '-' 徽章 title 带原因，不无声空白。
import { createContext, useContext } from 'react'
import { fmtBytes, fmtCpu, parseQty } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { MetricItem } from '@/hooks/useMetrics'

export function UsageCell({
  usage,
  capacity,
  cpu = false,
  reason,
}: {
  /** metrics-server usage 原始值（"123456789n" / "1234Ki"）；无数据传 undefined → '-' */
  usage?: string
  /** 同资源 capacity 原始值；给出则可算水位着色 */
  capacity?: string
  cpu?: boolean
  /** 无数据时的原因文案（metrics 服务不可用等）→ 挂在 '-' 的 title 上 */
  reason?: string
}) {
  const u = parseQty(usage)
  const c = parseQty(capacity)
  const hot = u != null && c != null && c > 0 && u / c >= 0.9
  const text = u == null ? '-' : cpu ? fmtCpu(u) : fmtBytes(u)
  return (
    <span
      className={cn(
        'font-mono text-xs tabular-nums',
        u == null && 'text-muted-foreground',
        hot && 'text-caution font-medium',
      )}
      title={usage ? `${usage}${capacity ? ` / ${capacity}` : ''}` : reason}
    >
      {text}
    </span>
  )
}

// ---------- 通用资源列表页（Node kind）用 Context 注入节点用量 ----------
// registry 列定义是纯函数拿不到外部数据；render 返回组件，组件内再读 Context。

/** Node 列表的 metrics 注入状态（ResourceListPage kind=Node 时提供） */
export interface NodeUsageState {
  /** name → NodeMetrics；metrics 拉取失败时为空 Map（服务断了不留旧数，诚实回 '-'） */
  map: Map<string, MetricItem>
  /** 拉取失败文案（404/503/超时）→ '-' 徽章 title 带原因；undefined = 正常或尚未返回 */
  unavailable?: string
}

export const NodeUsageContext = createContext<NodeUsageState | null>(null)

/** Node 列表的用量列：按 name 查 Context map，capacity 用行自身字段 */
export function NodeUsageCell({ name, usageKey, capacity, cpu }: { name: string; usageKey: 'cpu' | 'memory'; capacity?: string; cpu?: boolean }) {
  const state = useContext(NodeUsageContext)
  const usage = state?.map.get(name)?.usage?.[usageKey]
  return <UsageCell usage={usage} capacity={capacity} cpu={cpu} reason={usage == null ? state?.unavailable : undefined} />
}

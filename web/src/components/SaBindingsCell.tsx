// SA 列表「绑定」列单元（RBAC 报告 P2-1）：直绑 RB（同 ns）+ CRB 聚合的可读摘要。
// 页级数据 + Context + 单元格渲染——与 NsStatsCell 同款通道（registry 列定义是纯函数
// 拿不到页面数据，ResourceListPage（kind=ServiceAccount）页级各做一次 RB/CRB LIST，
// 经 SaBindingsContext 注入，勿逐行发请求）。
// 口径与 SA 详情「权限摘要」卡（SaPermsCard）同源，两处不互矛盾：
//   RB：subject.kind=ServiceAccount 且 name 相等且 (subject.namespace ?? 绑定 ns) = 本 ns；
//   CRB：subject.namespace 必填且等本 ns（kubectl auth can-i 同口径）；roleRef.name 非空。
// 三态诚实：数据未到 → Skeleton；LIST 失败 → '-'（失败不是空，不演 0）；
// 确证 0 绑定 → 灰 '-'（title 说明「无显式授权」基线，同详情卡口径）。
import { createContext, useContext, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { list } from '@/api/client'
import type { K8sObject } from '@/api/types'
import { t, tf } from '@/i18n'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { toneChip } from '@/lib/tone'

/** SA 的一条绑定摘要行（详情卡 SaBindingRow 同口径，列表不带角色规则反查） */
export interface SaBindingRef {
  roleKind: string
  roleName: string
}

/** 页级聚合状态。Map=null 表示数据未到；failed=任一 LIST 失败（列渲染 '-'） */
export interface SaBindingsValue {
  /** "<ns>/<sa>" → 绑定列表（RB+CRB 两侧都到手才构建；部分到手不拼半份事实） */
  bySa: Map<string, SaBindingRef[]> | null
  failed: boolean
}

export const SaBindingsContext = createContext<SaBindingsValue | null>(null)

/** RB/CRB 共用形状（registry 的 BindingDoc 不导出，按 API 原样就地窄声明，同 QuotaDoc 口径） */
export interface BindingListDoc extends K8sObject {
  subjects?: { kind?: string; name?: string; namespace?: string }[]
  roleRef?: { kind?: string; name?: string }
}

/**
 * 绑定聚合（纯函数，单测覆盖）：SA 详情卡同款匹配口径——
 * RB subject 可省略 namespace（= 绑定自身 ns）；CRB subject.namespace 必填。
 * 一条绑定对同一 SA 只记一行（同绑定内 subject 重复不虚增）；roleRef.name 空跳过。
 * 键 = "<ns>/<sa>"。
 */
export function aggregateSaBindings(rbs: BindingListDoc[], crbs: BindingListDoc[]): Map<string, SaBindingRef[]> {
  const m = new Map<string, SaBindingRef[]>()
  const push = (key: string, ref: SaBindingRef) => {
    const arr = m.get(key)
    if (arr) arr.push(ref)
    else m.set(key, [ref])
  }
  for (const b of rbs) {
    if (!b.roleRef?.name) continue
    const ref = { roleKind: b.roleRef.kind ?? '', roleName: b.roleRef.name }
    const keys = new Set<string>()
    for (const s of b.subjects ?? []) {
      // 省略后 ns 仍拿不到 = 数据异常，跳过
      const ns = s.namespace ?? b.metadata.namespace
      if (s.kind === 'ServiceAccount' && s.name && ns) keys.add(`${ns}/${s.name}`)
    }
    for (const k of keys) push(k, ref)
  }
  for (const b of crbs) {
    if (!b.roleRef?.name) continue
    const ref = { roleKind: b.roleRef.kind ?? '', roleName: b.roleRef.name }
    const keys = new Set<string>()
    for (const s of b.subjects ?? []) {
      // CRB 的 subject.namespace 必填（等本 ns 才算绑到本 ns 的 SA）
      if (s.kind === 'ServiceAccount' && s.name && s.namespace) keys.add(`${s.namespace}/${s.name}`)
    }
    for (const k of keys) push(k, ref)
  }
  return m
}

/**
 * SA 列表页级绑定聚合（仅 kind=ServiceAccount 启用）：RB（全 ns）与 CRB 各一页 LIST
 * （单页可完成：demo 集群量级一次 GET，无翻页循环），节奏同 useNsStats（30s 轮询）。
 * RBAC 拒绝/网络失败 → failed → 该列全 '-'，不演 0 不刷屏报错。
 */
export function useSaBindings(cluster: string, enabled: boolean): SaBindingsValue {
  const rbQ = useQuery({
    queryKey: ['sa-bindings-rb', cluster],
    queryFn: async () => (await list<BindingListDoc>(cluster, '/apis/rbac.authorization.k8s.io/v1/rolebindings')).items,
    enabled: enabled && !!cluster,
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  })
  const crbQ = useQuery({
    queryKey: ['sa-bindings-crb', cluster],
    queryFn: async () => (await list<BindingListDoc>(cluster, '/apis/rbac.authorization.k8s.io/v1/clusterrolebindings')).items,
    enabled: enabled && !!cluster,
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  })
  const bySa = useMemo(() => {
    // 双侧都确证到手才聚合：只到一侧就出数 = 把缺的一侧演成「没有」
    if (!rbQ.data || !crbQ.data) return null
    return aggregateSaBindings(rbQ.data, crbQ.data)
  }, [rbQ.data, crbQ.data])
  return useMemo(
    () => ({ bySa, failed: rbQ.isError || crbQ.isError }),
    [bySa, rbQ.isError, crbQ.isError],
  )
}

/**
 * 绑定列：N>0 = 中性徽章「N 绑定」+ hover title 逐行列 roleRef 的 kind/name（绑定不是
 * 异常，不上 caution 色）；确证 0 = 灰 '-'（非 0 不配徽章）；数据未到 = Skeleton；失败 = '-'。
 */
export function SaBindingsCell({ ns, name }: { ns: string; name: string }) {
  const s = useContext(SaBindingsContext)
  if (!s || s.failed) return <span className="text-muted-foreground" title={t('rbac:bindingsColFailed')}>-</span>
  if (!s.bySa) return <Skeleton className="h-3 w-12 rounded-sm" aria-label={t('sys:loading')} />
  const rows = s.bySa.get(`${ns}/${name}`) ?? []
  if (rows.length === 0)
    return (
      <span className="text-muted-foreground" title={t('rbac:saNoGrants')}>
        -
      </span>
    )
  return (
    <Badge
      variant="secondary"
      // 中性 chip 口径（registry 列 toneChip.muted 同款）：绑定只是事实，不是告警
      className={cn('h-4 shrink-0 px-1.5 py-0 text-xs font-normal', toneChip.muted)}
      title={rows.map(r => (r.roleKind ? `${r.roleKind}/${r.roleName}` : r.roleName)).join('\n')}
    >
      {tf('rbac:bindingsCount', { n: rows.length })}
    </Badge>
  )
}

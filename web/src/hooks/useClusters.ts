import { useQuery } from '@tanstack/react-query'
import { getConfig } from '@/api/client'
import type { ClusterConfig } from '@/api/types'

export function useClusters(): {
  clusters: ClusterConfig[]
  loading: boolean
  error: string | null
  /** headlamp 是否开启 --enable-dynamic-clusters；null=config 读不到（不表态，别让瞬时故障捏造「未开启」） */
  dynamicEnabled: boolean | null
} {
  const { data, isLoading, error } = useQuery({
    queryKey: ['config'],
    queryFn: getConfig,
    // F39-F5:集群增删发生在另一标签页的设置页,本地 invalidate 到不了本 tab;
    // 根组件永久订阅 + 全局 refetchOnWindowFocus:false → 名单停旧到手动刷新,
    // 切入已删集群只见 404。名单是会话必读廉价数据,单独恢复聚焦刷新
    refetchOnWindowFocus: true,
    // F40-F6:聚焦重取要过 isStale 门,原 staleTime=5min 把聚焦刷新吃掉大半
    // (删集群后 5 分钟内切回旧 tab 照旧 404)——降到全局同值,聚焦即生效
    staleTime: 30_000,
  })
  return {
    clusters: data?.clusters ?? [],
    loading: isLoading,
    error: error?.message ?? null,
    dynamicEnabled: data ? data.isDynamicClusterEnabled === true : null,
  }
}

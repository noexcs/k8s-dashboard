// Ingress 列表 class 列单元：值不在集群 IngressClass 列表时挂 caution 信号（详情页 banner 的列表侧延伸，
// 判据一致：只用 list 成功的数据表态）。诚实三态：加载中/拉取失败 ≠ 不存在，一律回退裸文本，绝不挂警示。
// queryKey 与 IngressEditor/详情页共享（['ing-editor-ingressclasses', cluster]），列表页零新增请求。
// cluster 取自路由段（本列只在 /c/:cluster/... 的列表路由内渲染，同 NsQuotaChip 就地解析路由的做法）。
import { useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { list } from '@/api/client'
import type { K8sObject } from '@/api/types'
import { useT } from '@/i18n'
import { cn } from '@/lib/utils'
import { toneDot } from '@/lib/tone'

export function IngressClassCell({ name }: { name: string }) {
  const t = useT()
  const { cluster } = useParams()
  const classesQ = useQuery({
    queryKey: ['ing-editor-ingressclasses', cluster],
    queryFn: () => list<K8sObject>(cluster!, '/apis/networking.k8s.io/v1/ingressclasses'),
    enabled: !!cluster,
    staleTime: 60_000,
    retry: 1,
  })
  // isSuccess 是唯一表态前提（与 IngressHonestyAlerts 同判据）：其余状态按「未知」渲染裸文本
  const missing = classesQ.isSuccess && !(classesQ.data?.items ?? []).some(c => c.metadata.name === name)
  if (!missing) return <span className="font-mono text-xs">{name}</span>
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs text-caution" title={t('ing:classMissingShort')}>
      {name}
      <span className={cn('size-2 shrink-0 rounded-full', toneDot.caution)} />
    </span>
  )
}

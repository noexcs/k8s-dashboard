import * as React from 'react'
import { Bubble } from '@/components/ui/bubble'
import { Message, MessageContent } from '@/components/ui/message'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

// 会话历史加载占位，移植自 chatcn registry `message-skeleton`
// (https://chatcn.dev/r/radix/message-skeleton.json，MIT)。适配：
// - 裁剪上游 items/chars 形状拟合与文本测量（本仓库历史消息没有行数/字符元数据，拟合无输入）
// - 骨架直接渲染在本仓库 Message/MessageContent/Bubble 里：气泡内边距、列宽、行高与
//   即将替换它的真消息同一套类，换入历史时零位移（上游也是这么论证构图的）
// - 条纹用 shadcn Skeleton（bg-muted + animate-pulse），入场走仓库统一的 animate-in fade-in；
//   reduced-motion 由 index.css 全局兜底
// 保留上游的关键体验：延迟出现（快加载不闪骨架）、用户/助手交替的明暗节奏、确定性伪随机宽度。

type SkeletonRole = 'user' | 'assistant'

export interface MessageSkeletonProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  /** 画几条消息。默认 4。 */
  count?: number
  /** 第一条是谁写的，之后交替。默认 user。 */
  startWith?: SkeletonRole
  /** 出现前先等这么多 ms，快加载不闪骨架。默认 200。 */
  delay?: number
  /** 播报给读屏器的文案（如「正在恢复会话」）。 */
  label: string
  /** dock 紧凑列（px-3 py-2）：与 AiChat compact 传给 MessageScrollerContent 的内边距同源。 */
  compact?: boolean
}

/** 确定性 0..1 值：同一种子画同样的宽度，不引入 Math.random。 */
function random(seed: number) {
  let s = (seed * 9301 + 49297) % 233280
  return () => {
    s = (s * 9301 + 49297) % 233280
    return s / 233280
  }
}

/** 用户轮：右对齐 tinted 气泡里的短条（宽度说"这是个短问题"）。 */
function UserSkeletonItem({ seed }: { seed: number }) {
  const r = random(seed)
  const width = `${(26 + r() * 42).toFixed(1)}%`
  return (
    <Message align="end" data-skeleton="">
      <MessageContent aria-hidden="true">
        <Bubble align="end" variant="tinted">
          <Skeleton className="h-3.5" style={{ width }} />
        </Bubble>
      </MessageContent>
    </Message>
  )
}

/** 助手轮：平铺段落条，末行收短（正文换行的自然形状）。 */
function AssistantSkeletonItem({ seed }: { seed: number }) {
  const r = random(seed)
  const count = 2 + Math.floor(r() * 4)
  const widths = Array.from({ length: count }, (_, i) =>
    i === count - 1 ? 34 + r() * 36 : 82 + r() * 18,
  )
  return (
    <Message data-skeleton="">
      <MessageContent aria-hidden="true">
        {widths.map((w, i) => (
          <Skeleton key={i} className="h-2.5" style={{ width: `${w.toFixed(1)}%` }} />
        ))}
      </MessageContent>
    </Message>
  )
}

/** 历史加载占位：摆在消息列将要渲染的位置（同列宽、同内边距、同间距）。 */
export function MessageSkeleton({
  count = 4,
  startWith = 'user',
  delay = 200,
  label,
  compact = false,
  className,
  ...props
}: MessageSkeletonProps) {
  const [shown, setShown] = React.useState(delay <= 0)
  React.useEffect(() => {
    if (delay <= 0) return
    const id = window.setTimeout(() => setShown(true), delay)
    return () => window.clearTimeout(id)
  }, [delay])

  const other: SkeletonRole = startWith === 'user' ? 'assistant' : 'user'
  const items = Array.from({ length: Math.max(0, count) }, (_, i) => ({
    from: i % 2 === 0 ? startWith : other,
    seed: 7 * 31 + i * 7,
  }))

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="message-skeleton"
      // 与 MessageScrollerContent 的聊天列同构图（max-w-3xl/gap-5 + 对应档内边距），换入历史零位移
      className={cn(
        'mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-5',
        compact ? 'px-3 py-2' : 'px-4 py-3',
        className,
      )}
      {...props}
    >
      <span className="sr-only">{label}</span>
      {shown && (
        <div className="flex animate-in flex-col gap-5 fade-in-0 duration-150">
          {items.map((item, i) =>
            item.from === 'user' ? (
              <UserSkeletonItem key={i} seed={item.seed} />
            ) : (
              <AssistantSkeletonItem key={i} seed={item.seed} />
            ),
          )}
        </div>
      )}
    </div>
  )
}

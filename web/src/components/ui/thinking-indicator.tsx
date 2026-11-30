import * as React from 'react'
import { cn } from '@/lib/utils'
import { formatElapsedDuration, useElapsed } from '@/hooks/use-elapsed'

// 首个 token 到来前的思考占位，移植自 chatcn registry `thinking-indicator`
// (https://chatcn.dev/r/radix/thinking-indicator.json，MIT)。适配：
// - 微光标题复用本仓库 @utility shimmer（chatcn 的 ShimmerText 同概念，暗色与
//   reduced-motion 处理 index.css 已内置），不再单设 shimmer-text.tsx
// - motif 变体（流式光标）不移植：本项目流式光标为静态方块（成文决策，不引入 blink/pulse）
// - label 必传：用户可见文案一律由调用方传 i18n 结果，组件内不写字符串
// - 计时复用 hooks/use-elapsed（上游内嵌 useSeconds，行为一致：整秒对齐滴答）
// 保留上游的关键体验：延迟出现——300ms 内结束什么都不显示（已发出的用户气泡就是反馈），
// 指示器永远不会一闪而过；隐藏态由调用方条件卸载，无需上游的 sr-only 保活。

/** 活跃后等 delay ms 再出现：短于延迟的等待什么都不显示。 */
function useDelayedPresence(active: boolean, delay = 300) {
  const [shown, setShown] = React.useState(false)

  React.useEffect(() => {
    if (!active) {
      setShown(false)
      return
    }
    const id = window.setTimeout(() => setShown(true), delay)
    return () => window.clearTimeout(id)
  }, [active, delay])

  return shown
}

export interface ThinkingIndicatorProps extends React.ComponentProps<'div'> {
  /** 模型工作中且尚无可见内容时为 true。默认 true。 */
  active?: boolean
  /** `label` 只显示微光词；`timer` 追加整秒计时。 */
  variant?: 'label' | 'timer'
  /** 状态词（如「思考中」）。也可传当前动作动词（「检索中」）。 */
  label: string
  /** 等待开始的时刻（epoch ms），给 timer 用。缺省时从 active 置真起算。 */
  startedAt?: number
  /** active 置真后隐藏这么久。默认 300ms。 */
  delay?: number
}

/** 思考占位：先静默 300ms，然后微光词出现；timer 变体在满 1s 后显示整秒耗时。 */
export function ThinkingIndicator({
  active = true,
  variant = 'label',
  label,
  startedAt,
  delay = 300,
  className,
  ...props
}: ThinkingIndicatorProps) {
  const shown = useDelayedPresence(active, delay)
  const [since, setSince] = React.useState<number>()
  React.useEffect(() => {
    if (active) setSince(s => s ?? Date.now())
    else setSince(undefined)
  }, [active])
  const { ms } = useElapsed({ running: shown && variant === 'timer', startedAt: startedAt ?? since })

  if (!shown) return null
  return (
    <div
      role="status"
      data-slot="thinking-indicator"
      data-variant={variant}
      className={cn('flex h-6 items-center gap-2 text-[13px]', className)}
      {...props}
    >
      <span className="inline-flex animate-in items-center gap-2 fade-in-0 duration-150">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
        <span className={cn('font-medium', variant === 'label' && 'shimmer')}>{label}</span>
        {variant === 'timer' && ms != null && ms >= 1000 && (
          <span aria-hidden="true" className="text-muted-foreground tabular-nums">
            {formatElapsedDuration(ms, { precise: false })}
          </span>
        )}
      </span>
    </div>
  )
}

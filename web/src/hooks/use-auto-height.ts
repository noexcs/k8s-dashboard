import * as React from 'react'

// 流式内容的平滑增高，移植自 chatcn registry `use-chatcn-auto-height`
// (https://chatcn.dev/r/radix/use-chatcn-auto-height.json，MIT)。
// 裁剪：去掉同文件上游的 useChatcnStickToBottom（本仓库由 @shadcn/react 的
// MessageScroller 负责 pin-bottom，重复实现会互相打架）。
// 上游设计要点：height 是流式场景唯一值得动画的布局属性——过渡短、有 max-height 封顶、
// 流结束就不再变化。每行流式内容因此缓入，而不是把下方内容一下顶跳。
// 返回 callback ref：面板展开后才挂载的内容也能量到。

/** 用 ResizeObserver 量内层元素高度，交给外层 wrapper 以 CSS 过渡 height。 */
export function useAutoHeight<T extends HTMLElement = HTMLDivElement>({
  enabled = true,
}: {
  enabled?: boolean
} = {}) {
  const [node, setNode] = React.useState<T | null>(null)
  const [height, setHeight] = React.useState<number>()

  React.useLayoutEffect(() => {
    if (!enabled || !node) {
      setHeight(undefined)
      return
    }
    setHeight(node.getBoundingClientRect().height)
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      const box = entry.borderBoxSize?.[0]
      setHeight(box ? box.blockSize : entry.target.getBoundingClientRect().height)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [enabled, node])

  return { innerRef: setNode as React.RefCallback<T>, height: enabled ? height : undefined }
}

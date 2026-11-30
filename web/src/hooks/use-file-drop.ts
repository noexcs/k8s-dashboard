import * as React from 'react'

// 输入区文件拖放，移植自 chatcn registry `use-chatcn-file-drop`
// (https://chatcn.dev/r/radix/use-chatcn-file-drop.json，MIT)。裁剪：
// - accept/reject 判定机制去掉：本仓库附件全收（文本类读内容、二进制/超限只留文件名），
//   判定发生在 onAttach 读取阶段，拖放阶段无需预审 → 状态只有 idle/over 两态
// - window 级 target 去掉：只挂元素（整页拦截会劫持页面其它拖拽）
// 保留上游的关键纪律：depth 计数防子元素 dragleave 抖动；hasFiles 守卫让文本拖拽
// 照常进 textarea 不被吞；dropEffect=copy 给出可放信号；disabled 时复位。

/** 拖的是文件而非文本片段：文本拖拽必须放行给 textarea 原生行为。 */
function hasFiles(event: DragEvent | React.DragEvent) {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

export function useFileDrop({
  disabled = false,
  onFiles,
}: {
  disabled?: boolean
  onFiles?: (files: File[]) => void
} = {}) {
  const optionsRef = React.useRef({ disabled, onFiles })
  optionsRef.current = { disabled, onFiles }
  const [over, setOver] = React.useState(false)
  const depth = React.useRef(0)

  const rootProps = React.useMemo(
    () => ({
      onDragEnter: (event: React.DragEvent) => {
        if (optionsRef.current.disabled || !hasFiles(event)) return
        event.preventDefault()
        depth.current += 1
        setOver(true)
      },
      onDragOver: (event: React.DragEvent) => {
        if (optionsRef.current.disabled || !hasFiles(event)) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      },
      onDragLeave: (event: React.DragEvent) => {
        if (optionsRef.current.disabled || !hasFiles(event)) return
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      },
      onDrop: (event: React.DragEvent) => {
        if (optionsRef.current.disabled || !hasFiles(event)) return
        event.preventDefault()
        depth.current = 0
        setOver(false)
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (files.length) optionsRef.current.onFiles?.(files)
      },
    }),
    [],
  )

  React.useEffect(() => {
    if (disabled) {
      depth.current = 0
      setOver(false)
    }
  }, [disabled])

  return { over, rootProps }
}

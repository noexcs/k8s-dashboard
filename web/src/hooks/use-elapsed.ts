import * as React from 'react'

// 步骤/回合耗时计时，移植自 chatcn registry `use-chatcn-elapsed`
// (https://chatcn.dev/r/radix/use-chatcn-elapsed.json，MIT)。
// 裁剪：去掉上游英文 aria 播报 speakChatcnDuration（本项目可见/播报文案一律走 i18n，
// 暂无耗时播报场景）。其余照抄上游：滴答按开始时刻对齐整秒（计数器恰好在 1s/2s 翻转，
// 不出现随机偏移——变快的计数器只会添噪）；停止时冻结实测耗时；调用方给的 durationMs 优先。

const NBSP = ' '

/** chatcn 的时长格式：数字 + 单位前不换行空格。precise 默认开——
 *  10s 内保留一位小数、1s 内显示 ms（适合已结束的步骤）；活计时/整秒读数传 precise:false。 */
export function formatElapsedDuration(ms: number, { precise = true }: { precise?: boolean } = {}) {
  const safe = Math.max(0, ms)
  if (precise && safe < 1000) return `${Math.max(1, Math.round(safe))}${NBSP}ms`
  const s = safe / 1000
  if (precise && s < 10) return `${s.toFixed(1)}${NBSP}s`
  if (s < 60) return `${precise ? Math.round(s) : Math.floor(s)}${NBSP}s`
  const totalS = Math.floor(s)
  const h = Math.floor(totalS / 3600)
  const m = Math.floor((totalS % 3600) / 60)
  const rest = totalS % 60
  if (h > 0) return `${h}${NBSP}h ${m}${NBSP}m`
  return `${m}${NBSP}m ${rest}${NBSP}s`
}

export interface UseElapsedOptions {
  /** 被计时的工作正在进行。 */
  running: boolean
  /** 开始时刻（epoch ms）。缺省时从首个 running 渲染起测。 */
  startedAt?: number
  /** 运行时给出的最终耗时。停止后优先于实测值。 */
  durationMs?: number
}

export interface UseElapsedResult {
  /** running 时为活计时 ms，停止后为最终耗时，未知时 undefined。 */
  ms: number | undefined
  running: boolean
}

/** 思考块/工具步骤/整轮的耗时 hook。 */
export function useElapsed({ running, startedAt, durationMs }: UseElapsedOptions): UseElapsedResult {
  const [autoStart, setAutoStart] = React.useState<number>()
  const [measured, setMeasured] = React.useState<number>()
  // 先空着、挂载后才读钟：render 期间不得读 Date.now（SSR/预渲染下两端不一致）
  const [now, setNow] = React.useState<number | null>(null)
  const start = startedAt ?? autoStart

  // 调用方不给起点就自己记。新一轮（再次 running）重新计时。
  React.useEffect(() => {
    if (!running) return
    if (startedAt === undefined) setAutoStart(prev => prev ?? Date.now())
    setMeasured(undefined)
    setNow(Date.now())
  }, [running, startedAt])

  // 停止时冻结实测耗时。
  const wasRunning = React.useRef(running)
  React.useEffect(() => {
    if (wasRunning.current && !running && start !== undefined) {
      setMeasured(Date.now() - start)
      setAutoStart(undefined)
    }
    wasRunning.current = running
  }, [running, start])

  React.useEffect(() => {
    if (!running || start === undefined) return
    let id: number
    const schedule = () => {
      const elapsed = Date.now() - start
      // 下一个整秒边界再加几 ms，舍入永远不会显示上一秒
      const wait = 1000 - (((elapsed % 1000) + 1000) % 1000) + 8
      id = window.setTimeout(() => {
        setNow(Date.now())
        schedule()
      }, wait)
    }
    schedule()
    return () => window.clearTimeout(id)
  }, [running, start])

  if (running)
    return { ms: start === undefined ? undefined : Math.max(0, (now ?? start) - start), running }
  return { ms: durationMs ?? measured, running }
}

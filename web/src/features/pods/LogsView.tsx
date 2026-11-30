// Pod 日志视图（参考 CLI Logs）：跟随/暂停/清空 + 关键字过滤高亮（⌘/Ctrl+F）+
// 全屏（⌘/Ctrl+Enter）+ 上次崩溃容器日志（previous，CrashLoopBackOff 取证）+
// 时间戳开关 + 下载 .log + 字号（⌘/Ctrl ±/0）。
// 自动滚动为既有行为：贴底跟随，上滚暂停，「滚动到底」按钮恢复。
import { Clock, Download, Filter, History, Maximize2, Minimize2, Pause, Play, RefreshCw, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { streamLogs } from '@/api/client'
import { ansiToNode, hasAnsi, stripAnsi } from '@/lib/ansi'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import {
  CodeBlock,
  CodeBlockContent,
} from '@/components/ui/code-block'
import { useCodeActions } from '@/components/code-actions'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { tf, useT } from '@/i18n'

const MAX_LINES = 5000
const TAIL = 500

export function LogsView(props: {
  cluster: string
  ns: string
  pod: string
  containers: string[]
}) {
  const { cluster, ns, pod, containers } = props
  const t = useT()
  const [container, setContainer] = useState(containers[0] ?? '')
  const [following, setFollowing] = useState(false)
  const [previous, setPrevious] = useState(false)
  const [filter, setFilter] = useState('')
  const [filtering, setFiltering] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [timestamps, setTimestamps] = useState(false)
  const [fontPx, setFontPx] = useState(12)
  const [lines, setLines] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  // follow 流被服务端正常结束的一次性说明（独立于 error：跟随开关翻转会让 effect
  // 重跑并清 error，说明必须活过那次重跑）
  const [ended, setEnded] = useState(false)
  const [stick, setStick] = useState(true)
  const containerRef = useRef<HTMLDivElement>(null)
  const bufRef = useRef('')
  const filterInputRef = useRef<HTMLInputElement>(null)

  const toggleFollow = () => {
    setEnded(false) // 「流已结束」说明随用户主动续流退场
    setFollowing(f => !f)
  }

  // F20-P3:「流正常结束→following 翻 false」会触发本 effect 重跑——旧 5000 行被
  // tail=500 快照整体替换、刚补账的末行作废;该路径既不清屏也不重连(流已结束),
  // 用一次性旗标跳过这一次重挂;真·切参重挂照常清屏
  const justEndedRef = useRef(false)
  // F20-P3:刷新代际——跟随中点刷新旧实现调 toggleFollow() 静默关掉跟随;
  // gen 重开同参数流,跟随态不变
  const [refreshGen, setRefreshGen] = useState(0)
  // F7-P3:切容器/previous/时间戳等同样重开全新拉流——「流已结束」说明必须一并退场,
  // 否则新流已在跑顶部还挂着「跟随中断」(此前仅 toggleFollow 清,其余入口全漏)
  useEffect(() => {
    setEnded(false)
  }, [cluster, ns, pod, container, previous, timestamps])

  useEffect(() => {
    if (justEndedRef.current) {
      justEndedRef.current = false
      return
    }
    setError(null)
    setLines([])
    const ac = new AbortController()
    // F13-P3:残段入 ref——曾为 effect 闭包 let,「清空」按钮只清 setLines,闭包 buf
    // 存活,下一 chunk 到达即把清空前的旧行尾巴补全成清空后的首行
    bufRef.current = ''

    const append = (text: string) => {
      bufRef.current += text
      // F20-P3:纯 \r(进度条/覆写类输出)永不结算——bufRef 无界增长且 lastIndexOf
      // 每次全串扫 O(n²);\r 也作行界结算,超 64KB 无行界则强制切断防无界
      if (bufRef.current.length > 65_536) {
        // F22-P3:\n 优先于 \r——CRLF 大块日志按 \r 切会让每段以 \n 开头,
        // 视图双倍行距+下载插入源不存在的空行;缓冲内无 \n 才退 \r
        const nl = bufRef.current.lastIndexOf('\n')
        const cut = nl >= 0 ? nl : bufRef.current.lastIndexOf('\r')
        if (cut >= 0) {
          const chunk = bufRef.current.slice(0, cut + 1)
          bufRef.current = bufRef.current.slice(cut + 1)
          emitLines(chunk.split(cut === nl ? '\n' : '\r'))
          return
        }
        const hard = bufRef.current.slice(0, 32_768)
        bufRef.current = bufRef.current.slice(32_768)
        // 末尾补 '' 喂 emitLines 的 pop 契约(丢的是补位,不是数据行)
        emitLines([hard + '…', ''])
        return
      }
      const nl = bufRef.current.lastIndexOf('\n')
      if (nl < 0) return
      const chunk = bufRef.current.slice(0, nl + 1)
      bufRef.current = bufRef.current.slice(nl + 1)
      // 只丢 chunk 尾部残段（下一条 delta 会补全），不 filter(Boolean)——日志里的
      // 真实空行必须保留（kubectl logs/Headlamp 口径，堆栈与 YAML 的排版依赖空行）
      emitLines(chunk.split('\n'))
    }
    /** \n 与 \r 两路共用的落行出口(保空行、丢尾残段由调用方保证) */
    const emitLines = (parts: string[]) => {
      parts.pop()
      if (parts.length === 0) return
      setLines(prev => {
        const next = prev.concat(parts)
        return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next
      })
    }

    void (async () => {
      try {
        await streamLogs(
          cluster,
          ns,
          pod,
          // previous 与 follow 互斥（API 400）：previous 拉上次崩溃实例日志时强制不跟随
          { container: container || undefined, tailLines: TAIL, follow: following && !previous, previous: previous || undefined, timestamps: timestamps || undefined },
          append,
          ac.signal,
        )
        // F6-P2:follow 流「正常 resolve」= 服务端关流(重启/代理掐断/apiserver 关流/Pod 删除)
        // ——不处理则 following 仍 true,UI 谎报跟随中,值班读成「容器没有新日志」。
        // 如实收尾:末行残段落账(W6)、跟随转关(一次点击即可续流)、给出结束说明
        if (!ac.signal.aborted && following && !previous) {
          // F21-P2/F22-P3:尾段直排结算,不经 append——append 的 >64KB 强制切断
          // 分支切完即 return,留尾死在 bufRef(流已关永不落账,≥64KB 末行尾部
          // 永久丢);直排与「阈值内 append('\n')」逐字等价:按 \n 拆全行、
          // 补位喂 pop 契约、\r 留在行内(与阈值内正常路径一致)
          if (bufRef.current) {
            const tail = bufRef.current
            bufRef.current = ''
            emitLines([...tail.split('\n'), ''])
          }
          justEndedRef.current = true
          setFollowing(false)
          setEnded(true)
        }
      } catch (err) {
        if (!ac.signal.aborted) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => ac.abort()
  }, [cluster, ns, pod, container, following, previous, timestamps, refreshGen])

  // 快捷键（仅本视图挂载期间；焦点在输入框内不拦 ⌘F）：⌘/Ctrl+F 过滤框，⌘/Ctrl+Enter 全屏，
  // ⌘/Ctrl ±/0 字号（参考 CLI 日志面板）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const inField = e.target instanceof HTMLElement && (e.target.closest('input') || e.target.closest('textarea') || e.target.closest('.xterm'))
      if (e.key.toLowerCase() === 'f' && !inField) {
        e.preventDefault()
        setFiltering(true)
        requestAnimationFrame(() => filterInputRef.current?.focus())
      } else if (e.key === 'Enter') {
        e.preventDefault()
        setFullscreen(v => !v)
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        setFontPx(v => Math.min(v + 1, 20))
      } else if (e.key === '-') {
        e.preventDefault()
        setFontPx(v => Math.max(v - 1, 9))
      } else if (e.key === '0') {
        e.preventDefault()
        setFontPx(12)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 滚动容器是 CodeBlockContent（pre），组件不转发 ref，从外层容器里取
  useEffect(() => {
    if (!stick) return
    const el = containerRef.current?.querySelector<HTMLElement>('[data-slot="code-block-content"]')
    if (el) el.scrollTop = el.scrollHeight
  }, [lines, stick])

  const onScroll = (e: React.UIEvent<HTMLPreElement>) => {
    const el = e.currentTarget
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    if (atBottom !== stick) setStick(atBottom)
  }

  // 过滤：大小写不敏感子串，在 ANSI 剥除后的纯文本上匹配（色码会切断原始行的子串）；
  // 仅过滤激活时逐行渲染（未过滤且无色码走整段字符串快路径，5000 行不掉帧）。
  // 有色码（多数 npm/jest/go 日志）时逐行 + '\n' span 渲染：pre 内联流保留原始行距。
  const lower = filter.trim().toLowerCase()
  const stripped = useMemo(() => (lines.some(hasAnsi) ? lines.map(stripAnsi) : lines), [lines])
  const hasAny = stripped !== lines
  const text = stripped.join('\n')
  const filtered = lower ? stripped.filter(l => l.toLowerCase().includes(lower)) : null
  const shownText = filtered ? filtered.join('\n') : text
  const { wrap, actions } = useCodeActions(shownText, `${pod}-${container || 'all'}.log`)

  const highlight = (line: string, i: number) => {
    if (!lower) return line
    const parts: React.ReactNode[] = []
    let rest = line
    let n = 0
    while (true) {
      const idx = rest.toLowerCase().indexOf(lower)
      if (idx < 0) break
      if (idx > 0) parts.push(rest.slice(0, idx))
      parts.push(<mark key={n++} className="rounded-sm bg-caution/40 text-foreground">{rest.slice(idx, idx + lower.length)}</mark>)
      rest = rest.slice(idx + lower.length)
    }
    parts.push(rest)
    return <div key={i}>{parts}</div>
  }

  // 未过滤但含色码：逐行 ansiToNode，'\n' 用 span 保留 pre 内联换行（行距与快路径一致）
  const ansiRows = !filtered && hasAny
    ? lines.map((l, i) => (
        <span key={i}>
          {ansiToNode(l)}
          {i < lines.length - 1 ? '\n' : ''}
        </span>
      ))
    : null

  const downloadLogs = () => {
    const blob = new Blob([shownText.endsWith('\n') ? shownText : shownText + '\n'], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${pod}-${container || 'all'}${timestamps ? '-ts' : ''}.log`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className={fullscreen ? 'fixed inset-0 z-50 flex min-h-0 flex-col bg-background p-4' : 'flex h-full min-h-0 flex-col'}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        {containers.length > 1 && (
          <Select value={container} onValueChange={setContainer}>
            <SelectTrigger className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {containers.map(c => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Button
          variant={following ? 'default' : 'outline'}
          onClick={toggleFollow}
        >
          {following ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
          {following ? t('pods:logsPause') : t('pods:logsFollow')}
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            setLines([])
            setError(null)
            bufRef.current = ''
          }}
        >
          <Trash2 className="size-3.5" />
          {t('pods:logsClear')}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => {
            // F20-P3:旧实现 toggleFollow()——跟随中点刷新=静默暂停跟随,
            // 用户预期「重拉且继续跟随」;改为 gen 重开,跟随态不动
            setLines([])
            setError(null)
            setEnded(false)
            setRefreshGen(g => g + 1)
          }}
        >
          <RefreshCw className="size-3.5" />
        </Button>
        <Button
          variant={previous ? 'default' : 'outline'}
          title={t('pods:logsPrevTip')}
          onClick={() => setPrevious(p => !p)}
        >
          <History className="size-3.5" />
          {t('pods:logsPrev')}
        </Button>
        <Button
          variant={timestamps ? 'default' : 'outline'}
          size="icon"
          title={t('pods:logsTsTip')}
          onClick={() => setTimestamps(v => !v)}
        >
          <Clock className="size-3.5" />
        </Button>
        <Button variant="outline" size="icon" title={t('pods:logsDownloadTip')} onClick={downloadLogs} disabled={lines.length === 0}>
          <Download className="size-3.5" />
        </Button>
        {filtering ? (
          <span className="relative">
            <Filter className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={filterInputRef}
              value={filter}
              onChange={e => setFilter(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  setFilter('')
                  setFiltering(false)
                }
              }}
              placeholder={t('pods:logsFilterPlaceholder')}
              className="w-44 pl-7 pr-7 text-[13px]"
              autoFocus
            />
            <button
              type="button"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={() => {
                setFilter('')
                setFiltering(false)
              }}
            >
              <X className="size-3" />
            </button>
          </span>
        ) : (
          <Button variant="outline" size="icon" title={t('pods:logsFilterTip')} onClick={() => setFiltering(true)}>
            <Filter className="size-3.5" />
          </Button>
        )}
        {!stick && (
          <Button
            variant="ghost"
            className="text-caution hover:text-caution"
            onClick={() => setStick(true)}
          >
            {t('pods:logsFollowBottom')}
          </Button>
        )}
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {filtered
            ? tf('pods:logsLineFiltered', { n: filtered.length, total: lines.length })
            : tf('pods:logsLineCount', { n: lines.length, max: MAX_LINES })}
        </span>
        <Button
          variant="ghost"
          size="icon"
          title={fullscreen ? t('pods:logsExitFull') : t('pods:logsFullTip')}
          onClick={() => setFullscreen(f => !f)}
        >
          {fullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
        </Button>
      </div>

      {error && (
        <Alert variant="destructive" className="mb-2">
          {error}
        </Alert>
      )}
      {ended && !error && (
        <Alert className="mb-2">{t('pods:logsStreamEnded')}</Alert>
      )}

      <div ref={containerRef} className="min-h-0 flex-1">
        <CodeBlock className="h-full">
          {actions}
          <CodeBlockContent
            wrap={wrap}
            onScroll={onScroll}
            className="flex-1"
            style={{ fontSize: `${fontPx}px` }}
          >
            {lines.length === 0 ? (
              <span className="text-muted-foreground">{t('pods:logsEmpty')}</span>
            ) : filtered && filtered.length === 0 ? (
              <span className="text-muted-foreground">{tf('pods:logsFilterEmpty', { q: filter.trim() })}</span>
            ) : filtered ? (
              filtered.map((l, i) => highlight(l, i))
            ) : ansiRows ? (
              ansiRows
            ) : (
              text
            )}
          </CodeBlockContent>
        </CodeBlock>
      </div>
    </div>
  )
}

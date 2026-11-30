// 可复用 AI 聊天组件：AI SDK v7 useChat 接服务端 AI 执行服务（同源 /ai/*，推理在 ai-exec 进程内执行，
// 渲染层照抄 shadcn 官方 chat pattern（ui.shadcn.com/docs/ai-elements/radix/chat.md）：
// 流协议契约见 ai-exec/lib/adapter.js 头部映射表。
// MessageScroller 套件 + Message/Bubble + Trace（reasoning/工具步骤）+ Markdown + InputGroup，
// 用户轮无入场动画：发送是键盘高频路径（animate skill 频率表：键盘触发=不动画）。
// 26 个工具（12 只读 + 14 写/执行）在 ai-exec 进程内执行，TOOL_META 仅用于 UI 展示。
// 会话持久在服务端：sessionId 与 URL query ?session= 双向同步（跨设备续聊链接）。
import { useEffect, useRef, useState } from 'react'
import type { HTMLAttributes, ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useChat } from '@ai-sdk/react'
import type { UIMessage } from 'ai'
import {
  AlertTriangle,
  Boxes,
  Circle,
  CircleCheck,
  History,
  MessageCircleDashed,
  MessageSquareText,
  ArrowDown,
  SquarePen,
  X,
} from 'lucide-react'
import {
  abortAiSession,
  getAiSessionMessages,
  listAiModels,
  listAiSessions,
} from '@/api/ai'
import type { AiChatMessage, AiPermission } from '@/api/ai'
import { age } from '@/lib/format'
import { readLs, removeLs, writeLs } from '@/lib/storage'
import { cn } from '@/lib/utils'
import { Markdown } from '@/components/markdown'
import { PromptInput, type PromptInputFile } from '@/components/ai-elements/prompt-input'
import { tf, useT } from '@/i18n'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Message, MessageContent } from '@/components/ui/message'
import { MessageSkeleton } from '@/components/ui/message-skeleton'
import { ThinkingIndicator } from '@/components/ui/thinking-indicator'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace'
import { createServerTransport } from './server-transport'
import { contextGuideChipKeys, formatContextRef, formatPageForAI, resourceContextKey, usePageContext, useResourceContext } from './context'
import { subscribeAsk, takePendingAsk } from './askBus'
import { ApprovalRow, AttachedFileCard, CopyAnswer, StepRow, splitAttachmentBlocks, type ChatPart, type ReasoningPart, type TextPart, type ToolPart } from './MessageParts'

// ---------- 组件 ----------

/**
 * 审批续流自动重发的条件（替代内置 lastAssistantMessageIsCompleteWithApprovalResponses）。
 * 内置谓词要求最后一步的**全部**工具 part 处于终态；但 confirm 模式下模型同一步发多个工具
 * （一个被门控 + 其余排在门后排队）时，排队工具的 part 永远停在 input-available
 * （sequential 执行，run parked 在门上）→ 内置条件永不成立 → 审批 POST 永不发出 →
 * 服务端闸门永久挂起（实测死锁）。
 * 放宽为：任一 assistant 消息存在已裁决（approval-responded）的工具 part 即重发。
 * 扫全部消息而非仅最后一条（R2 P2-1）：用户在批准卡后先补发一条新消息时，只看
 * last 会让旧审批卡的续流永不发出 → 服务端闸门挂到 TTL。responded part 在续流
 * 成功后必转 output-* 终态（条件转假，无循环）；续流失败的消息进 SDK 的
 * interruptedMessageIds，shouldSendAutomatically 直接拒绝。
 * @param {UIMessage[]} messages
 * @returns {boolean}
 */
function hasUnsentApprovalResponse(messages: UIMessage[]): boolean {
  return messages.some(
    m =>
      m.role === 'assistant' &&
      m.parts.some(
        p =>
          (p.type === 'dynamic-tool' || p.type.startsWith('tool-')) &&
          'state' in p &&
          p.state === 'approval-responded',
      ),
  )
}

export interface AiChatProps {
  cluster: string
  /** 全屏模式：显示顶部标题栏（/ai 页用）；卡片模式省略（dashboard 卡片自带标题） */
  showHeader?: boolean
  /** 紧凑模式：卡片内使用，收缩内边距 */
  compact?: boolean
  className?: string
  /** 悬浮 dock 的关闭回调：header 右端渲染 X；整页 /ai 不传 */
  onClose?: () => void
  /** 流式回复状态上抛（FAB 收起时据此显示 live 点） */
  onBusyChange?: (busy: boolean) => void
  /** header 容器透传（悬浮 dock 用它挂拖拽 onPointerDown + cursor 样式） */
  headerProps?: HTMLAttributes<HTMLDivElement>
  /** header 右端按钮组里、X 之前插入的额外按钮（悬浮/停靠切换等） */
  headerExtra?: ReactNode
}

/** 权限选择持久化 key（跨刷新记忆；默认 confirm） */
const PERMISSION_STORAGE_KEY = 'k8s-ai-permission'

/** 同集群全局单活动会话（round-4 M2）：AiChat 有两个挂载点（/ai 整页 + Fab dock），
 *  Fab 在 /ai 页被卸载、URL ?session= 又随任意菜单导航丢 query——去一趟别的页面回来
 *  面板变新会话，多轮上下文只能从历史里捞（persona M2 实录）。把「本集群最后活跃的
 *  会话 id」记在 localStorage，两个挂载点挂载时都恢复它（URL ?session= 仍优先，
 *  跨设备续聊链接不变）。权衡：/ai 页与悬浮面板不再是两条互不相干的会话，
 *  一侧开新会话/切历史，另一侧下次挂载跟着走——值班要的就是「回到刚才那段对话」。 */
function activeSessionKey(cluster: string) {
  return `k8s-ai-session:${cluster}`
}

/** 本地时区 ISO 8601 日期+时刻（带 ±HH:mm 偏移）。M7 时间锚：模型只认这行知道「现在」，
 *  缺失时会把几分钟前的操作说成「昨天」。toISOString() 是 UTC，跨时区会差一天——不用它。 */
function localIso(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}

/** 把发送时拼入的注入行（[当前时间]/资源上下文行/[回答要求] 尾行）与用户正文分离：
 *  气泡只显示正文，注入行进折叠附注（诚实可见性不变，只是从刷屏改为按需展开）。
 *  纯前缀识别，认不出的行一律留在正文（宁可多显示，不可藏内容）。 */
function splitInjected(text: string, tFn: (key: string) => string) {
  const lines = text.split('\n')
  // 资源上下文行取当前语言模板的前缀（{kind} 之前部分）；日期/回答要求为固定标记前缀
  const prefixes = [tFn('aictx:injectLine').split('{')[0], '[当前时间]', '[回答要求]', '[Answer style]']
  let i = 0
  while (i < lines.length && prefixes.some(p => lines[i].startsWith(p))) i++
  let j = lines.length
  while (j > i && /^\[(?:回答要求|Answer style)\]/.test(lines[j - 1])) j--
  return { header: lines.slice(0, i), body: lines.slice(i, j).join('\n'), tail: lines.slice(j) }
}

/** 用户消息气泡：正文 + 注入行折叠附注（时间锚/资源上下文/历史 [回答要求] 行，默认收起）。
 *  附件块（send() 拼进正文的 50KB 文本）拆成附件卡，防气泡被文件内容撑爆。 */
function UserBubbleText({ text, dimmed = false }: { text: string; dimmed?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const { header, body, tail } = splitInjected(text, t)
  const injected = [...header, ...tail]
  // 附件块从正文剥离成卡；解析不出（模板漂移/围栏嵌套）时原样显示，不丢内容
  const { body: mainBody, files } = splitAttachmentBlocks(body, t)
  return (
    <BubbleContent className="whitespace-pre-wrap text-sm leading-6">
      {mainBody}
      {files.length > 0 && (
        <div className="mt-1.5 flex w-full min-w-0 flex-col items-start gap-1.5 whitespace-normal">
          {files.map((f, i) => (
            <AttachedFileCard key={`${f.name}-${i}`} name={f.name} content={f.content} dimmed={dimmed} />
          ))}
        </div>
      )}
      {injected.length > 0 && (
        <div className={cn('mt-1 w-full border-t border-border/40 pt-1 text-left', dimmed && 'opacity-70')}>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(o => !o)}
            className="text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground"
          >
            {tf('ai:injectedLines')}
          </button>
          {open && (
            <div className="mt-1 rounded-sm bg-muted/60 px-2 py-1.5 font-mono text-[11px] leading-5 text-muted-foreground">
              {injected.join('\n')}
            </div>
          )}
        </div>
      )}
    </BubbleContent>
  )
}

export function AiChat({ cluster, showHeader = false, compact = false, className, onClose, onBusyChange, headerProps, headerExtra }: AiChatProps) {
  const t = useT()
  // 裁决即时生效：批准/拒绝后 FAB 角标立刻归零/递减（30s 轮询只兜「人在面板外」）
  const pendingQc = useQueryClient()
  // 「本会话免询」白名单：此前授完即隐身——审计页里白名单写与逐条批准的写同貌，
  // 会话内也看不到/想不起免过什么。chips 行让授权在 UI 可见（撤销=换档，账在审计页）
  const [autoAllowed, setAutoAllowed] = useState<string[]>([])
  const [allowErr, setAllowErr] = useState(false)
  // 模型列表：GET /ai/models（models.json 目录容器构建期注入 env，进程内不变 → staleTime 5min）
  const modelsQuery = useQuery({
    queryKey: ['ai-models'],
    queryFn: listAiModels,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  const models = modelsQuery.data ?? []
  const aiReady = models.length > 0

  // 模型：默认取列表第一个；切换即下次发送生效（transport 发送时取最新值，不清会话）
  const [model, setModel] = useState('')
  const selectedModel = model || (models[0]?.id ?? '')

  // 工具执行权限：只读/写确认/完全权限（localStorage 记忆；默认写确认——真实集群写操作先批准）
  // 读写全走 lib/storage 守卫（r7 M-3 收口）：存储禁用环境读=默认值、写=丢跨刷新记忆，不抛
  const [permission, setPermission] = useState<AiPermission>(() => {
    const v = readLs(PERMISSION_STORAGE_KEY)
    return v === 'readonly' || v === 'confirm' || v === 'full' ? v : 'confirm'
  })
  useEffect(() => {
    writeLs(PERMISSION_STORAGE_KEY, permission)
  }, [permission])

  // 会话：state + URL query ?session= 双向同步（跨设备续聊链接）；另落 per-cluster
  // localStorage（M2 全局单活动会话，见 activeSessionKey 注释）
  // URL → state：挂载时读一次并恢复会话（见下方 restore effect）；state → URL/存储：
  // replaceState + localStorage（都不动路由栈）
  const [sessionId, setSessionId] = useState<string | null>(
    () => {
      // F27-P3:空串 ?session=(AiChatFab 链接 `sessionId ?? ''`、截断分享链都是生产者)
      // 曾按有效 id 进恢复态——restore effect 的 `if (!urlSession) return` 在唯一落闸点
      // 之前 return,restoring 永挂:输入/发送/历史/新建全禁用+骨架常驻且无补救。
      // 空值一律视同无参数,回落本机存储
      const raw = new URLSearchParams(window.location.search).get('session')?.trim()
      return raw || readLs(activeSessionKey(cluster)) || null
    },
  )
  /** 挂载恢复闸门（低#3，restore effect 见下）：带会话 id 挂载即进恢复态 */
  const [restoring, setRestoring] = useState(() => sessionId != null)
  // Q1#6：恢复/切换失败此前全静默——「没加载出来」被表演成「会话是空的」，且无任何补救入口提示
  const [restoreErr, setRestoreErr] = useState('')
  /** r6 M2 世代闸：reset/切会话每次 ++，作废在途的挂载恢复/切换异步。两处异步的
   *  落地步（setMessages/setAutoAllowed/setSessionId）前必须比对捕获世代，晚到的旧
   *  结果就地丢弃——否则深链恢复期间点新建/切历史，晚到的 setMessages 覆写新会话，
   *  消息流与 sessionId 分岔。钮的 disabled 只挡恢复态，挡不住切换互踩，世代是第二道闸 */
  const restoreGen = useRef(0)
  const sessionIdRef = useRef(sessionId)
  /** 低#3：?session= 是链接携带的未验证值。restoring 期间存储同步冻结（既不 set 也不
   *  remove）——旧链「先覆写后校验」会让坏 ?session= 挂载瞬间顶掉、再在校验失败时清空
   *  本机活动会话 key，一条坏链接连坐毁掉本机正常的跨页恢复。 */
  const storageSyncPaused = useRef(false)
  /** 挂载瞬间的 ?session=（此后 URL 会被同步 effect 改写，须在 effect 前定格）：
   *  校验失败时据此区分来源——URL 来的坏 id 与本机存储无关，不代为清 key；
   *  存储里的旧 id 经列表确认已不存在，才按常规 removeLs 清掉 */
  const urlSessionAtMount = useRef<string | null>(new URLSearchParams(window.location.search).get('session')?.trim() || null)
  useEffect(() => {
    sessionIdRef.current = sessionId
    if (!restoring) {
      // 守卫写（r7 M-3）：存储禁用时静默丢跨页恢复，URL 同步照常执行——旁路失败不拦业务路径
      if (sessionId) writeLs(activeSessionKey(cluster), sessionId)
      else if (storageSyncPaused.current) storageSyncPaused.current = false // 坏 ?session= 被拒：清的是链接值，存储 key 原样留给下次挂载
      else removeLs(activeSessionKey(cluster))
    }
    const url = new URL(window.location.href)
    if (sessionId) url.searchParams.set('session', sessionId)
    else url.searchParams.delete('session')
    window.history.replaceState(window.history.state, '', url)
  }, [sessionId, cluster, restoring])

  // 会话重置/切集群时自增 → 重挂载 PromptInput，清空其内部附件状态
  const [sessionKey, setSessionKey] = useState(0)
  const [input, setInput] = useState('')

  // 「问 AI」总线：列表/详情页的问 AI 入口把诊断请求预填进输入框（面板由 Fab 唤起）。
  // 双挂载点（/ai 整页 + Fab 隐藏面板）各自消费互不干扰；挂载时兜底取一次 pending
  useEffect(() => {
    const fill = (text: string) => setInput(prev => (prev.trim() ? `${prev}\n${text}` : text))
    const unsub = subscribeAsk(fill)
    const p = takePendingAsk()
    if (p) fill(p)
    return unsub
  }, [])

  // 当前页面资源上下文（详情路由 → 非空；随路由切换自动更新）。
  // ✕「本会话忽略」按资源 key 记忆：同一会话内切回别的资源上下文自然回来；
  // 新会话/切会话（sessionKey 变化）清除忽略，上下文重新可用。
  const routeCtx = useResourceContext()
  // 页面感知：任意路由的语义描述随每轮发送（transport 闭包取最新）
  const pageCtx = usePageContext()
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  useEffect(() => {
    setDismissedKey(null)
  }, [sessionKey])
  // cluster 校验：上下文资源必须属于本聊天面板的集群（防御路由参数与 props 不一致）
  const activeCtx =
    routeCtx && routeCtx.cluster === cluster && resourceContextKey(routeCtx) !== dismissedKey
      ? routeCtx
      : null

  // transport：指向同源 /ai/chat；每次渲染重建，闭包取最新 cluster/model/sessionId/permission
  // 「拒绝并说明」的理由旁路（toolCallId → note）：SDK 审批形状只带 approved 布尔
  const denyNotesRef = useRef(new Map<string, string>())
  const transport = aiReady
    ? createServerTransport({
        cluster,
        model: () => selectedModel,
        sessionId: () => sessionIdRef.current,
        permission: () => permission,
        page: () => formatPageForAI(pageCtx),
        denyNotes: () => denyNotesRef.current,
      })
    : undefined

  const {
    messages,
    sendMessage,
    status,
    error,
    stop,
    setMessages,
    clearError,
    addToolApprovalResponse,
    // M4：批准卡挂起（run parked）期间输入不被阻塞——新消息进 SDK 本地队列，
    // 渲染在卡片下方（可见、可撤回），当前审批裁决且 run 收尾后自动逐条发送。
    // 不用「直接 POST 新 prompt」老路：那会在服务端 parked 门上叠第二条并发流，
    // 两条流同时改写消息 parts，状态错乱。
    experimental_queuedMessages,
    experimental_removeQueuedMessage,
  } = useChat<AiChatMessage>({
    transport,
    experimental_queue: true,
    // 原生审批：存在已裁决未续流的审批 part → 自动重发 /chat（approvals 续流请求）
    sendAutomaticallyWhen: ({ messages }) => hasUnsentApprovalResponse(messages as UIMessage[]),
  })

  // 会话内切历史会话：switchSession 恢复的白名单经 ref 过继给本 effect——
  // 直接 setAutoAllowed(sess.autoAllowed) 会被本 effect 的无条件清空抹掉（React 批处理必然后跑）
  const autoAllowSeed = useRef<string[] | null>(null)
  useEffect(() => {
    setAutoAllowed(autoAllowSeed.current ?? [])
    autoAllowSeed.current = null
    setAllowErr(false)
  }, [sessionId])
  // AI 经 disposition_set 登记处置 → 开着的首页/巡检页必须跟上：
  // AI 说「已登记」而值班屏还说「没人管」= 双账本
  // 按产出条数一次性触发：messages 每流式帧换引用，布尔判定会让历史里
  // 存在任一 disposition_set 输出后每帧空转 invalidate
  const dispWriteSeen = useRef(0)
  useEffect(() => {
    const n = messages.reduce(
      (acc, m) =>
        acc +
        ((m.parts ?? []).some(
          (pt: { type?: string; state?: string; toolName?: string }) =>
            pt.state === 'output-available' && (pt.type === 'tool-disposition_set' || (pt.type === 'dynamic-tool' && pt.toolName === 'disposition_set')),
        )
          ? 1
          : 0),
      0,
    )
    if (n > dispWriteSeen.current) {
      dispWriteSeen.current = n
      void pendingQc.invalidateQueries({ queryKey: ['dispositions', cluster] })
    }
  }, [messages, cluster, pendingQc])

  // F5-P1：续流以 error 收尾（批准卡放置超 TTL 自动拒、停止后再点批准）时 SDK 不回滚
  // approval-responded part——isWaitingForUser 恒真，此后每条消息只进队列永不发送。
  // SDK 只在 interrupted 结局自愈（记 interruptedMessageIds），error 无人管，本地收口：
  // 把最后一条 assistant 上已裁决未续流的 part 落为 output-error（如实：续流失败）。
  // 谓词/等待判定随之转假；下一次用户发送走 sendMessages 会清 isQueuePaused，队列自愈。
  useEffect(() => {
    if (status !== 'error') return
    const last = messages[messages.length - 1]
    if (!last || last.role !== 'assistant') return
    if (!last.parts.some(p => 'state' in p && p.state === 'approval-responded')) return
    setMessages(prev =>
      prev.map(m =>
        m.id !== last.id
          ? m
          : {
              ...m,
              parts: m.parts.map(p =>
                'state' in p && p.state === 'approval-responded'
                  ? ({ ...p, state: 'output-error', errorText: t('ai:approvalResumeFailed') } as (typeof m.parts)[number])
                  : p,
              ),
            },
      ),
    )
  }, [status, messages, setMessages, t])

  // 挂载恢复：URL 带 ?session= 时，先经会话列表确认其属于当前集群
  //（防止切集群时 ?session= 被带过来），再拉历史消息。
  // restoring 声明已上移到 sessionId 旁（低#3：同步 effect 需要它作存储写入门闸）
  useEffect(() => {
    const urlSession = sessionIdRef.current
    if (!urlSession) return
    let cancelled = false
    // r6 M2：捕获启动世代——期间任何 reset/切会话都会 bump 它，本恢复的落地步整体作废
    const gen = restoreGen.current
    void (async () => {
      try {
        const list = await listAiSessions(cluster)
        if (cancelled || gen !== restoreGen.current) return
        if (!list.some(s => s.id === urlSession)) {
          // 会话不属于当前集群（或已失效）→ 清 URL 参数，从新会话开始。
          // 低#3：校验对象来自 ?session= 时它压根没进过存储（restoring 期间同步冻结），
          // 拒绝时也不许顺手清存储（removeLs）——本机活动会话 key 原样保留，坏链接零连坐
          if (urlSessionAtMount.current === urlSession) storageSyncPaused.current = true
          setSessionId(null)
          setSessionKey(k => k + 1)
          return
        }
        const sess = await getAiSessionMessages(urlSession)
        if (cancelled || gen !== restoreGen.current) return
        if (sess.messages.length > 0) setMessages(sess.messages)
        if (sess.autoAllowed.length > 0) setAutoAllowed(sess.autoAllowed)
        setRestoreErr('')
      } catch (e) {
        // 服务暂不可达 / 网络抖动：保留 sessionId（下次发送在服务端续上），历史留空——但失败必须上墙
        // F5-P3：成功路径与 finally 都比对世代，catch 同闸——否则 reset/切会话后
        // 晚到的失败把旧错误横幅贴到新空白会话（Q2F1 意图被绕穿）
        if (cancelled || gen !== restoreGen.current) return
        setRestoreErr(e instanceof Error ? e.message : String(e))
      } finally {
        // 世代已换 = 现任切换/reset 持有 restoring 闸门，本异步无权落闸
        if (!cancelled && gen === restoreGen.current) setRestoring(false)
      }
    })()
    return () => {
      cancelled = true
      restoreGen.current += 1 // 卸载同样作废在途的切换/恢复异步（Q1#13，与后继切换同门）
    }
  }, []) // 仅挂载时（切集群由父层 key 重挂载，天然重置）

  // 服务端首帧（start.messageMetadata）携带新分配的 sessionId → 同步到 state（上方 effect 回写 URL）
  useEffect(() => {
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant')
    const sid = lastAssistant?.metadata?.sessionId
    if (sid && sid !== sessionIdRef.current) setSessionId(sid)
  }, [messages])


  const busy = status === 'submitted' || status === 'streaming'

  useEffect(() => {
    onBusyChange?.(busy)
  }, [busy, onBusyChange])

  // F31-P6:清草稿只跟 cluster 走。「服务就绪」以前挂在同一 effect 的 deps 上——
  // 模型列表落地瞬间把刚预填的「问 AI」问题(askBus 注入,无就绪门)连同附件抹掉,
  // 且输入框当时 disabled,用户根本看不到"填过又被清"
  const lastClearedCluster = useRef<string | null>(null)
  useEffect(() => {
    if (lastClearedCluster.current === cluster) return
    lastClearedCluster.current = cluster
    setInput('')
    setSessionKey(k => k + 1)
  }, [cluster, aiReady])

  // 发送：附件拼进消息（文本内容进代码块；二进制/超限只提文件名）
  // 上下文注入（诚实可见，非隐藏 system 注入；气泡折叠附注回显，上下文条 ✕ 忽略后不再拼接）：
  // - 自动上下文头 = [当前时间] 行（M7：每次发送现取 new Date()，修时间锚缺失的「昨天」幻觉）
  //   + 资源引用行（详情路由激活时）
  // - 尾行「回答要求」指令后缀已整条移除（产品决定：不再向消息注入任何作答提示词；
  //   历史消息里的 [回答要求] 行仍按折叠附注回显，见 splitInjected）
  const send = (raw: string, files: PromptInputFile[]) => {
    const text = raw.trim()
    if (!text || busy || restoring || !aiReady) return
    setInput('')
    const header = [`[当前时间] ${localIso(new Date())}`]
    if (activeCtx) {
      header.push(tf('aictx:injectLine', { kind: activeCtx.kind, ref: formatContextRef(activeCtx) }))
    }
    let full = header.join('\n') + '\n' + text
    for (const f of files) {
      full +=
        f.content != null
          ? tf('ai:attachmentContent', { name: f.name, content: f.content })
          : tf('ai:attachmentBinary', { name: f.name })
    }
    void sendMessage({ text: full })
  }

  /** r7 L-1：SDK 的排队消息活在 Chat 实例上，setMessages([])/换会话都不清它——dev 实测
   *  （5199，挂批准卡→排 2 条→新建）旧队残留，之后任一次发送触发 ai 包 Chat.settleQueue
   *  （队列非空且无在途请求即逐条外发），旧会话排的消息被灌进新会话并以新 sessionId 发出。
   *  会话重置/切换必须经 experimental_removeQueuedMessage 逐条显式清队（SDK 无 clearQueue API）。 */
  const clearQueue = () => {
    for (const q of experimental_queuedMessages ?? []) experimental_removeQueuedMessage(q.id)
  }

  const reset = () => {
    restoreGen.current++ // r6 M2：作废在途恢复/切换，防其晚到覆写新开的空白会话
    clearQueue() // r7 L-1：见 clearQueue 注释
    setMessages([])
    clearError()
    setRestoreErr('') // Q2F1：新空白会话没加载过任何东西，旧失败横幅不得跟着「新建」存活
    dispWriteSeen.current = 0 // F5-P3：计数按「含 disposition_set 输出的消息条数」，
    // 不随会话清零则切会话后 n > seen 恒假，AI 登记的处置态永远不再触发刷新（双账本）
    setInput('')
    setSessionId(null) // → effect 移除 URL 的 ?session=
    setSessionKey(k => k + 1)
  }

  // 历史会话：popover 打开时查询列表（每次打开重取），点选即恢复（拉历史消息 → 换入当前会话）
  const [historyOpen, setHistoryOpen] = useState(false)
  const sessionsQuery = useQuery({
    queryKey: ['ai-sessions', cluster],
    queryFn: () => listAiSessions(cluster),
    enabled: historyOpen,
    staleTime: 0, // 每次打开都刷新（新会话随时产生）
  })
  const switchSession = (id: string) => {
    setHistoryOpen(false)
    if (id === sessionIdRef.current) return
    clearQueue() // r7 L-1：旧会话排的消息不许灌进切过去的会话（见 clearQueue 注释）
    if (busy) stop() // 先中止当前 run 再切换
    // r6 M2：捕获本次切换世代；期间被 reset/再次切换取代则本异步只查不落
    const gen = ++restoreGen.current
    setRestoring(true)
    void (async () => {
      try {
        const sess = await getAiSessionMessages(id)
        if (gen !== restoreGen.current) return
        setMessages(sess.messages)
        dispWriteSeen.current = 0 // F5-P3：见 reset 同注释——计数与会话同生命周期
        autoAllowSeed.current = sess.autoAllowed
        clearError()
        setInput('')
        setSessionId(id) // → effect 回写 URL ?session=（跨设备链接跟着变）
        setSessionKey(k => k + 1)
        setRestoreErr('')
      } catch (e) {
        // 服务暂不可达：保留当前会话——但「点击像没生效」必须给出可见原因（Q1#6）
        // F29-P3:catch 也要过世代闸(F5-P3 注释「catch 同闸」此处曾失约)——
        // 快切 B→C 且 B 迟滞 reject,旧错误横幅会贴进正在显示的 C 会话
        if (gen !== restoreGen.current) return
        setRestoreErr(e instanceof Error ? e.message : String(e))
      } finally {
        if (gen === restoreGen.current) setRestoring(false)
      }
    })()
  }

  const handleStop = () => {
    // 先切断本地 SSE，再通知服务端中止 pi run（服务端工具调用/LLM 调用一并停止；fire-and-forget）
    stop()
    const sid = sessionIdRef.current
    if (sid) abortAiSession(sid)
  }

  const last = messages[messages.length - 1]
  const thinking =
    busy &&
    last?.role === 'assistant' &&
    !last.parts.some(
      p =>
        (p.type === 'text' && p.text) ||
        (p.type === 'reasoning' && p.text) ||
        p.type === 'dynamic-tool' ||
        p.type.startsWith('tool-'),
    )

  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
      <div className={cn('relative flex h-full min-h-0 flex-col bg-background', className)}>
        {showHeader && (
          <div {...headerProps} className={cn('flex h-11 shrink-0 items-center gap-2 px-4', headerProps?.className)}>
            <div className="ml-auto flex items-center gap-1">
              {/* 本地 Provider：应用无全局 TooltipProvider（同 GatedButton 约定），缺失即崩 */}
              <TooltipProvider delayDuration={300}>
              {headerExtra}
              {/* 历史会话：打开即查列表，点选恢复；Tooltip 补齐裸图标发现性 */}
              <Tooltip>
              <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
                <PopoverTrigger asChild>
                  {/* F5-P3：TooltipTrigger 直接子曾是 Radix Popover（headless Root，
                      不渲染 DOM/转发 ref）→ 真按钮拿不到 hover，Tooltip 永不弹。
                      正解是两 Trigger 叠槽共同落在 Button 上（Radix 文档同款组合） */}
                  <TooltipTrigger asChild>
                  {/* r6 M2：恢复期禁止再开历史/新建——晚到的恢复结果会覆写切换后的会话，
                      disabled 是第一道闸（世代守卫兜第二道） */}
                  <Button variant="ghost" size="icon" className="size-8" aria-label={t('ai:history')} disabled={busy || restoring}>
                    <History className="size-3.5" />
                  </Button>
                  </TooltipTrigger>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-72 p-1.5">
                  <div className="px-2 py-1 text-xs font-medium text-muted-foreground">{t('ai:history')}</div>
                  {sessionsQuery.isLoading ? (
                    <div className="flex items-center gap-2 px-2 py-3 text-[13px] text-muted-foreground">
                      <Spinner className="size-3.5" />
                      {t('ai:loading')}
                    </div>
                  ) : sessionsQuery.isError ? (
                    // r6 M1：查询失败不得塌成「暂无历史会话」——「查不到」和「没有」
                    // 是两回事（同下方流式错误条的 role=alert + 重试纪律）
                    <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-2 text-[13px] text-destructive">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 break-words">
                        {tf('res:loadFailed', {
                          msg: sessionsQuery.error instanceof Error ? sessionsQuery.error.message : String(sessionsQuery.error),
                        })}
                      </span>
                      <Button variant="ghost" size="xs" className="shrink-0 text-[13px]" onClick={() => void sessionsQuery.refetch()}>
                        {t('sys:retry')}
                      </Button>
                    </div>
                  ) : (sessionsQuery.data ?? []).length === 0 ? (
                    <div className="px-2 py-3 text-[13px] text-muted-foreground">{t('ai:noSessions')}</div>
                  ) : (
                    <div className="max-h-72 overflow-y-auto">
                      {[...(sessionsQuery.data ?? [])]
                        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                        .map(s => (
                          <button
                            key={s.id}
                            onClick={() => switchSession(s.id)}
                            aria-current={s.id === sessionId ? 'true' : undefined}
                            className={cn(
                              'flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/60',
                              s.id === sessionId && 'bg-muted',
                            )}
                          >
                            <span className="w-full truncate text-[13px] font-medium" title={s.title || undefined}>{s.title || t('ai:unnamedSession')}</span>
                            <span className="text-xs text-muted-foreground">
                              {age(s.updatedAt)}
                              {s.id === sessionId ? t('ai:currentSession') : ''}
                            </span>
                          </button>
                        ))}
                    </div>
                  )}
                </PopoverContent>
              </Popover>
                <TooltipContent>{t('ai:history')}</TooltipContent>
              </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8"
                      aria-label={t('ai:newSession')}
                      onClick={reset}
                      disabled={busy || restoring}
                    >
                      {/* ↻ 运维语境读作「刷新」；新建会话用笔形 */}
                      <SquarePen className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t('ai:newSession')}</TooltipContent>
                </Tooltip>
              {onClose && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button variant="ghost" size="icon" className="size-8" aria-label={t('core:close')} onClick={onClose}>
                      <X className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t('core:close')}</TooltipContent>
                </Tooltip>
              )}
              </TooltipProvider>
            </div>
          </div>
        )}

        <div className="min-h-0 flex-1">
          {modelsQuery.isLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-[13px] text-muted-foreground">
              <Spinner className="size-3.5" />
              {t('ai:loadingModels')}
            </div>
          ) : !aiReady ? (
            <Empty className="h-full">
              <EmptyHeader className="max-w-md">
                <EmptyMedia variant="icon">
                  <MessageCircleDashed />
                </EmptyMedia>
                {/* F39-F6:modelsQuery retry:false 且 dock 永不卸载——一次 502 曾与
                    「真没配模型」同貌且全仓无 ['ai-models'] 失效点,面板恒「未就绪」
                    而旁侧待批角标照常跳数;失败态给病因+出口(F36-P3 同口径) */}
                {modelsQuery.isError ? (
                  <>
                    <EmptyTitle>{t('ai:modelsLoadFailed')}</EmptyTitle>
                    <EmptyDescription>{modelsQuery.error?.message ?? String(modelsQuery.error)}</EmptyDescription>
                    <Button size="sm" variant="outline" onClick={() => void modelsQuery.refetch()}>
                      {t('sys:retry')}
                    </Button>
                  </>
                ) : (
                  <>
                    <EmptyTitle>{t('ai:serviceNotReady')}</EmptyTitle>
                    <EmptyDescription>{t('ai:serviceNotReadyDesc')}</EmptyDescription>
                  </>
                )}
              </EmptyHeader>
            </Empty>
          ) : restoring ? (
            /* 历史恢复占位（chatcn message-skeleton 适配版）：骨架气泡按聊天列构图，
               快加载不闪、换入历史零位移；孤 Spinner 一行读起来像卡死而非加载 */
            <MessageSkeleton className="h-full" compact={compact} label={t('ai:restoringSession')} />
          ) : messages.length === 0 ? (
            <div className="flex h-full flex-col">
            {restoreErr && (
              <div role="alert" className="m-3 mb-0 flex items-start gap-2 self-center rounded-md border border-caution/40 bg-caution/10 px-3 py-2 text-[13px] text-caution">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1">{tf('ai:restoreFail', { err: restoreErr })}</span>
                <Button variant="ghost" size="xs" className="text-[13px]" onClick={() => setRestoreErr('')}>{t('ai:close')}</Button>
              </div>
            )}
            <Empty className="h-full">
              <EmptyHeader className="max-w-md">
                <EmptyMedia variant="icon" className="size-10 [&_svg]:size-5">
                  <MessageSquareText />
                </EmptyMedia>
                <EmptyDescription>{t('ai:emptyDesc')}</EmptyDescription>
              </EmptyHeader>
              {/* 引导问题是空态的行动指引，必须与空态同构图（此前锚在输入区上方互不相干） */}
              <EmptyContent className="flex-row flex-wrap justify-center gap-2">
                {contextGuideChipKeys(activeCtx).map(k => {
                  const q = tf(k, { kind: activeCtx?.kind ?? '' })
                  return (
                    <Button key={k} variant="outline" size="xs" className="min-h-8 shrink-0" onClick={() => send(q, [])}>
                      {q}
                    </Button>
                  )
                })}
              </EmptyContent>
            </Empty>
            </div>
          ) : (
            <MessageScroller className="h-full min-h-0">
              <MessageScrollerViewport>
                <MessageScrollerContent
                  aria-busy={busy}
                  className={cn(
                    'mx-auto w-full max-w-3xl gap-5',
                    compact ? 'px-3 py-2' : 'px-4 py-3',
                  )}
                >
                  {messages.map(m => {
                    if (m.role === 'user') {
                      return (
                        <MessageScrollerItem key={m.id} messageId={m.id} scrollAnchor>
                          <Message align="end">
                            <MessageContent>
                              {/* 正文进气泡；注入行（时间锚/资源上下文/回答要求）折叠在气泡内附注 */}
                              <Bubble align="end" variant="tinted">
                                <UserBubbleText
                                  text={m.parts.filter((p): p is TextPart => p.type === 'text').map(p => p.text).join('')}
                                />
                              </Bubble>
                            </MessageContent>
                          </Message>
                        </MessageScrollerItem>
                      )
                    }

                    const streaming = busy && m === messages.at(-1)
                    const isPendingApproval = (p: ChatPart): p is ToolPart =>
                      (p.type === 'dynamic-tool' || p.type.startsWith('tool-')) &&
                      'state' in p &&
                      p.state === 'approval-requested'
                    // 按 parts 原始时间序渲染：连续的 思考/工具 段合并进一个 Trace，正文 part 打断分段——
                    // 若按类型分组（全部步骤在前、全部正文在后），模型中途说的正文会拼到所有工具后面，时序错乱。
                    const isStep = (p: ChatPart): p is ReasoningPart | ToolPart =>
                      (p.type === 'reasoning' || p.type === 'dynamic-tool' || p.type.startsWith('tool-')) &&
                      !isPendingApproval(p)
                    type Segment =
                      | { t: 'trace'; key: number; items: (ReasoningPart | ToolPart)[] }
                      | { t: 'text'; key: number; text: string }
                      | { t: 'approval'; key: number; part: ToolPart }
                    const segments: Segment[] = []
                    m.parts.forEach((part, idx) => {
                      if (isPendingApproval(part)) {
                        // 待批准的工具 part：shadcn pattern 里 pending approval 是「提示」，渲染在 Trace 之外
                        segments.push({ t: 'approval', key: idx, part })
                      } else if (part.type === 'text') {
                        segments.push({ t: 'text', key: idx, text: part.text })
                      } else if (isStep(part)) {
                        const last = segments[segments.length - 1]
                        if (last && last.t === 'trace') last.items.push(part)
                        else segments.push({ t: 'trace', key: idx, items: [part] })
                      }
                    })

                    return (
                      <MessageScrollerItem key={m.id} messageId={m.id}>
                        <Message>
                          {/* 轮内段间距 8 < 轮间 12（MessageScrollerContent gap-3）：组内紧、组间松 */}
                          <MessageContent className="gap-2">
                            {segments.map((seg, si) =>
                              seg.t === 'trace' ? (() => {
                                // r8#1：runOpen 用全局 busy → 第二条 run 流式期间，上一条已收尾
                                // run 的台账红错/拒绝分账/已停止标暂时退化绿勾「全部完成」30 秒。
                                // 按消息自判：只有本条在流式或本条挂着批准卡才算未收尾。
                                const runOpen = streaming || m.parts.some(p => isPendingApproval(p))
                                const rows = seg.items.map((part, i) => (
                                  <StepRow
                                    key={
                                      'toolCallId' in part
                                        ? part.toolCallId
                                        : 'id' in part && part.id
                                          ? part.id
                                          : i
                                    }
                                    part={part}
                                    streaming={streaming}
                                    runClosed={!runOpen}
                                  />
                                ))
                                // 完成态台账收成一行（平铺 7+ 行占屏 1/4）。
                                // r7 M-1：标题曾是「已完成 N 步」且把拒绝/失败/stale/停止时
                                // 未决的步骤全算进「完成」——与行尾自述自相矛盾。标题改为中性
                                // 总数「共 N 步」（不做完成度声明），未完成类目各行尾分账：
                                // 真错红、拒绝/停止中性、stale 专句「中断未生效」（未作用于集群）。
                                // r6 新手B：run 未收尾（流式中/卡在批准卡）时一律中性「N 步未
                                // 完成」+title 说可能原因——中途红「失败」会被当成集群故障。
                                const isStalePart = (p: ChatPart) => 'stale' in p && p.stale === true
                                const errFails = seg.items.filter(
                                  p => 'state' in p && p.state === 'output-error' && !isStalePart(p),
                                ).length
                                const deniedFails = seg.items.filter(
                                  p => 'state' in p && p.state === 'output-denied' && !isStalePart(p),
                                ).length
                                const fails = errFails + deniedFails
                                const staleSteps = seg.items.filter(isStalePart).length
                                // 停止后冻在 input-* 的排队工具：没执行过，不得计入「完成」——行尾中性计数
                                const stoppedSteps = seg.items.filter(
                                  p =>
                                    p.type !== 'reasoning' &&
                                    'state' in p &&
                                    (p.state === 'input-streaming' || p.state === 'input-available'),
                                ).length
                                if (streaming) {
                                  return (
                                    <div key={seg.key} className="animate-in fade-in-0 duration-150">
                                      <Trace>{rows}</Trace>
                                    </div>
                                  )
                                }
                                return (
                                  // 流式中在上面 return 走了平铺分支;能到这行的必是完成态。
                                  // key 固定 -d 后缀:平铺→收行是不同 key,remount 重放 fade 不硬跳
                                  <div key={`${seg.key}-d`} className="animate-in fade-in-0 duration-150">
                                    <TraceCollapsible>
                                    <TraceCollapsibleTrigger className="w-full">
                                      <TraceLine status={errFails > 0 && !runOpen ? 'error' : undefined} className="text-[13px]">
                                        {/* r7 M-1：勾只发给真·善终的 run——收尾后有拒绝/stale/停止步骤时
                                            对勾就是「演完成」的图形版，退中性圆圈，颜色让给行尾分账 */}
                                        <TraceIcon>
                                          {/* r9 低-1：runOpen(流式/挂批准卡)一律中性圈——图标兜底曾是
                                              CircleCheck，卡批准的 run 上方演对勾，违上两条注释的图标纪律 */}
                                          {runOpen ? (
                                            <Circle className="size-3.5" />
                                          ) : errFails > 0 ? (
                                            <AlertTriangle className="size-3.5" />
                                          ) : deniedFails + staleSteps + stoppedSteps > 0 ? (
                                            <Circle className="size-3.5" />
                                          ) : (
                                            <CircleCheck className="size-3.5" />
                                          )}
                                        </TraceIcon>
                                        <TraceTitle className="text-[13px]">{tf('ai:traceSummary', { n: seg.items.length })}</TraceTitle>
                                        {runOpen ? (
                                          fails > 0 && (
                                            <TraceDescription className="text-xs text-muted-foreground" title={t('ai:traceUnfinishedHint')}>
                                              {tf('ai:traceUnfinished', { n: fails })}
                                            </TraceDescription>
                                          )
                                        ) : (
                                          <>
                                            {errFails > 0 && <TraceDescription className="text-negative text-xs">{tf('ai:traceFails', { n: errFails })}</TraceDescription>}
                                            {deniedFails > 0 && <TraceDescription className="text-xs text-muted-foreground">{tf('ai:traceDeniedSteps', { n: deniedFails })}</TraceDescription>}
                                            {staleSteps > 0 && (
                                              <TraceDescription className="text-xs text-muted-foreground" title={t('ai:traceStaleHint')}>
                                                {tf('ai:traceStale', { n: staleSteps })}
                                              </TraceDescription>
                                            )}
                                            {stoppedSteps > 0 && <TraceDescription className="text-xs text-muted-foreground">{tf('ai:traceStopped', { n: stoppedSteps })}</TraceDescription>}
                                          </>
                                        )}
                                      </TraceLine>
                                    </TraceCollapsibleTrigger>
                                    <TraceCollapsibleContent>
                                      <div className="space-y-1">{rows}</div>
                                    </TraceCollapsibleContent>
                                  </TraceCollapsible>
                                  </div>
                                )
                              })() : seg.t === 'text' ? (
                                seg.text ? (
                                  <div key={seg.key} className={streaming ? 'animate-in fade-in-0 duration-150' : undefined}>
                                    <Markdown>{seg.text}</Markdown>
                                    {streaming && si === segments.length - 1 && (
                                      // 流式出字指示：静态方块光标（不用 blink/pulse）
                                      <span aria-hidden className="mt-1 inline-block size-2 align-middle bg-foreground/60" />
                                    )}
                                  </div>
                                ) : null
                              ) : (
                                <ApprovalRow
                                  key={`approval-${'toolCallId' in seg.part ? seg.part.toolCallId : seg.key}`}
                                  part={seg.part}
                                  onRespond={(id, approved, note) => {
                                    if (!approved && note) denyNotesRef.current.set(id, note)
                                    addToolApprovalResponse({ id, approved })
                                    // 先本地摘除再 invalidate 对账：裁决真正生效在之后的续流 POST，
                                    // 只 invalidate 的话 GET 抢在 POST 前返回原清单，幽灵角标再挂 30s
                                    pendingQc.setQueryData<{ items: { toolCallId: string }[] }>(['ai-pending'], old =>
                                      old ? { items: old.items.filter(i => i.toolCallId !== id) } : old,
                                    )
                                    void pendingQc.invalidateQueries({ queryKey: ['ai-pending'] })
                                  }}
                                  onAllowSession={
                                    sessionId
                                      ? (id, toolName) => {
                                          // 先登记白名单再批成本卡：同会话后续同名工具直接执行。
                                          // 失败不能吞——吞错的授权表现为「卡片又出现了」而无任何解释
                                          void fetch('/ai/autoallow', {
                                            method: 'POST',
                                            headers: { 'content-type': 'application/json' },
                                            body: JSON.stringify({ sessionId, toolName, cluster }),
                                          })
                                            .then(r => (r.ok ? (r.json() as Promise<{ autoAllowed?: string[] }>) : Promise.reject(new Error(String(r.status)))))
                                            // F5-P3：晚到响应只许落在发起请求的会话上——期间切了会话就丢弃，
                                            // 否则新会话免询 chips 显示上一段的名单（UI 谎报授权范围）
                                            .then(d => {
                                              if (sessionIdRef.current === sessionId) setAutoAllowed(d.autoAllowed ?? [])
                                            })
                                            .catch(() => {
                                              if (sessionIdRef.current === sessionId) setAllowErr(true)
                                            })
                                          addToolApprovalResponse({ id, approved: true })
                                        }
                                      : undefined
                                  }
                                />
                              ),
                            )}
                          {(() => {
                            const all = segments.filter(x => x.t === 'text').map(x => x.text).join('\n\n').trim()
                            return all ? <CopyAnswer text={all} /> : null
                          })()}
                          </MessageContent>
                        </Message>
                      </MessageScrollerItem>
                    )
                  })}

                  {/* M4：批准卡不阻塞提问——批准挂起期间发出的新消息在此排队可见（卡片留在原位），
                      裁决且当前 run 收尾后自动逐条发送；未发出前可撤回 */}
                  {(experimental_queuedMessages ?? []).map(q => (
                    <MessageScrollerItem key={q.id}>
                      <Message align="end">
                        <MessageContent>
                          <Bubble align="end" variant="tinted" className="opacity-60">
                            <UserBubbleText
                              dimmed
                              text={q.parts
                                .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
                                .map(p => p.text)
                                .join('')}
                            />
                          </Bubble>
                          <div className="flex items-center justify-end gap-2 px-1 text-[11px] text-muted-foreground">
                            <span>{t('ai:queuedHint')}</span>
                            <button
                              type="button"
                              aria-label={t('ai:removeQueued')}
                              title={t('ai:removeQueued')}
                              className="grid size-4 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                              onClick={() => experimental_removeQueuedMessage(q.id)}
                            >
                              <X className="size-3" />
                            </button>
                          </div>
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  ))}

                  {thinking && (
                    <MessageScrollerItem>
                      <Message>
                        <MessageContent>
                          {/* 首个 token 前的思考占位（chatcn thinking-indicator 适配版）：
                              300ms 内结束不闪、微光标题、满 1s 起整秒计时 */}
                          <ThinkingIndicator
                            variant="timer"
                            label={t('ai:thinking')}
                            className="px-1 py-0.5"
                          />
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  )}

                  {restoreErr && (
                    <MessageScrollerItem>
                      <div role="alert" className="flex items-start gap-2 rounded-md border border-caution/40 bg-caution/10 px-3 py-2 text-[13px] text-caution">
                        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 break-words">{tf('ai:restoreFail', { err: restoreErr })}</span>
                        <Button variant="ghost" size="xs" className="text-[13px]" onClick={() => setRestoreErr('')}>{t('ai:close')}</Button>
                      </div>
                    </MessageScrollerItem>
                  )}
                  {error && (
                    <MessageScrollerItem>
                      <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-[13px] text-destructive">
                        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 break-words">{error.message || t('ai:unreachableShort')}</span>
                        <Button
                          variant="ghost"
                          size="xs"
                          className="text-[13px]"
                          onClick={() => {
                            const u = [...messages].reverse().find(m => m.role === 'user')
                            // 只取回正文：注入行由 send() 在重发时重新拼装（时间锚要现取）
                            if (u)
                              setInput(
                                splitInjected(
                                  u.parts
                                    .filter((p): p is TextPart => p.type === 'text')
                                    .map(p => p.text)
                                    .join('\n'),
                                  t,
                                ).body,
                              )
                            clearError()
                          }}
                        >
                          {t('ai:retryRefill')}
                        </Button>
                        <Button variant="ghost" size="xs" className="text-[13px]" onClick={clearError}>
                          {t('ai:close')}
                        </Button>
                      </div>
                    </MessageScrollerItem>
                  )}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton className="z-10 bottom-2 start-auto end-6 translate-x-0 shadow-md rtl:translate-x-0">
                <ArrowDown />
                <span className="sr-only">{t('ai:scrollToEnd')}</span>
              </MessageScrollerButton>
            </MessageScroller>
          )}
        </div>

        <div className={cn('mx-auto w-full max-w-3xl shrink-0', compact ? 'px-3 py-2' : 'px-4 py-3')}>
          {/* 上下文条：当前路由指向资源详情时显示（输入框上方）；✕ 本会话忽略后不再拼接注入行 */}
          {activeCtx && (
            <div className="mb-2 flex h-7 items-center gap-1.5 rounded-md border bg-muted/40 px-2 text-[13px]">
              <Boxes className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 text-muted-foreground">{t('aictx:barLabel')}</span>
              <span className="shrink-0 font-medium">{activeCtx.kind}</span>
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                {formatContextRef(activeCtx)}
              </span>
              <button
                className="ml-auto grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={t('aictx:dismiss')}
                title={t('aictx:dismiss')}
                onClick={() => setDismissedKey(resourceContextKey(activeCtx))}
              >
                <X className="size-3" />
              </button>
            </div>
          )}
          {/* 会话免询白名单可见化 + 授权失败可见 */}
          {(autoAllowed.length > 0 || allowErr) && (
            <div className="mb-2 flex min-h-7 flex-wrap items-center gap-1.5 text-xs" title={t('ai:autoAllowedHint')}>
              {/* r6 L4：失败行必须可关——此前挂着直到切会话才清（无定时器纪律：清除=显式动作） */}
              {allowErr && (
                <span className="flex items-center gap-1 text-caution">
                  {t('ai:autoAllowFail')}
                  <button
                    type="button"
                    aria-label={t('core:close')}
                    title={t('core:close')}
                    className="grid size-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => setAllowErr(false)}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              )}
              {autoAllowed.map(name => (
                <span key={name} className="inline-flex items-center gap-1.5 rounded-sm border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  <span aria-hidden className="size-1.5 rounded-full bg-caution" />
                  {name}
                </span>
              ))}
              {autoAllowed.length > 0 && <span className="text-muted-foreground">{t('ai:autoAllowedSuffix')}</span>}
            </div>
          )}
                    {/* 输入区 = shadcn AI Elements PromptInput（附件/模型选择/发送停止在组件内自持） */}
          <PromptInput
            key={sessionKey}
            value={input}
            onChange={setInput}
            onSend={send}
            busy={busy}
            onStop={handleStop}
            disabled={!aiReady || restoring}
            models={models}
            selectedModel={selectedModel}
            onModelChange={setModel}
            permission={permission}
            onPermissionChange={(p) => {
              setPermission(p)
              // 服务端换档即清白名单（server 同语义）：UI 同步摘 chip，不留「隐形但生效」的假授权
              setAutoAllowed([])
            }}
            className={compact ? 'min-h-8' : undefined}
            compact={compact}
          />
        </div>
      </div>
    </MessageScrollerProvider>
  )
}

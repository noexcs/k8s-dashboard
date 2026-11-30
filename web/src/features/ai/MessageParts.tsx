// AI 聊天的消息片段渲染层（与 AiChat 主体分离：主体只管 useChat 会话/输入/历史）。
// 与服务端 UIMessageStream 的 part 形状同构：reasoning / tool-* / dynamic-tool。
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  Copy,
  FileText,
  Pencil,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { AiChatMessage } from '@/api/ai'
import { tf, useT } from '@/i18n'
import { highlightCode } from '@/lib/highlighter'
import { cn } from '@/lib/utils'
import { clipboardWrite } from '@/lib/clipboard'
import { Markdown } from '@/components/markdown'
import { useAutoHeight } from '@/hooks/use-auto-height'
import { formatElapsedDuration, useElapsed } from '@/hooks/use-elapsed'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from '@/components/ui/code-block'
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item'
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment'
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

export type ChatPart = AiChatMessage['parts'][number]
export type TextPart = Extract<ChatPart, { type: 'text' }>
export type ReasoningPart = Extract<ChatPart, { type: 'reasoning' }>
export type ToolPart = Extract<ChatPart, { type: `tool-${string}` } | { type: 'dynamic-tool' }>

/** 26 个工具 → 3 类字形(只读 Search/写 Pencil/执行 Terminal)。图标只分类不叙事,mono 工具名是
 * 唯一精确标识;中文标题已承载语义(unslop 二轮:26 字形超记忆容量,Stethoscope=诊断、
 * Wind=drain 属双关装饰,Send 与输入区发送语义撞车) */
const TOOL_META: Record<string, { icon: LucideIcon; label: string }> = {
  cluster_overview: { icon: Search, label: 'ai:toolClusterOverview' },
  top: { icon: Search, label: 'ai:toolTop' },
  list_pods: { icon: Search, label: 'ai:toolListPods' },
  get_pod: { icon: Search, label: 'ai:toolGetPod' },
  pod_logs: { icon: Search, label: 'ai:toolPodLogs' },
  list_events: { icon: Search, label: 'ai:toolListEvents' },
  list_deployments: { icon: Search, label: 'ai:toolListDeployments' },
  helm_releases: { icon: Search, label: 'ai:toolHelmReleases' },
  node_view: { icon: Search, label: 'ai:toolNodeView' },
  diff_yaml: { icon: Search, label: 'ai:toolDiffYaml' },
  diagnose: { icon: Search, label: 'ai:toolDiagnose' },
  inspect_report: { icon: Search, label: 'ai:toolInspectReport' },
  k8s_get: { icon: Search, label: 'ai:toolK8sGet' },
  drain: { icon: Pencil, label: 'ai:toolDrain' },
  disposition_set: { icon: Pencil, label: 'ai:toolDispositionSet' },
  k8s_request: { icon: Pencil, label: 'ai:toolK8sRequest' },
  apply_yaml: { icon: Pencil, label: 'ai:toolApplyYaml' },
  delete_resource: { icon: Pencil, label: 'ai:toolDeleteResource' },
  scale: { icon: Pencil, label: 'ai:toolScale' },
  rollout: { icon: Pencil, label: 'ai:toolRollout' },
  wait_rollout: { icon: Search, label: 'ai:toolWaitRollout' },
  patch_resource: { icon: Pencil, label: 'ai:toolPatchResource' },
  helm_install: { icon: Pencil, label: 'ai:toolHelmInstall' },
  helm_upgrade: { icon: Pencil, label: 'ai:toolHelmUpgrade' },
  helm_uninstall: { icon: Pencil, label: 'ai:toolHelmUninstall' },
  helm_rollback: { icon: Pencil, label: 'ai:toolHelmRollback' },
  exec_pod: { icon: Terminal, label: 'ai:toolExecPod' },
}

export function StepRow({
  part,
  streaming,
  runClosed = false,
}: {
  part: ReasoningPart | ToolPart
  streaming: boolean
  /** 本次 run 已收尾（不在流式、也无挂起批准卡）：未决工具 part 可如实标「已停止」 */
  runClosed?: boolean
}) {
  if (part.type === 'reasoning') {
    // F5-P2：abort 不收尾悬挂 reasoning part（SDK 只在 reasoning-end 置 done）——
    // run 已收尾还转「思考中」+ 永动秒表；runClosed 兜底与同段工具步「已停止」同口径
    return <ReasoningRow text={part.text} running={part.state === 'streaming' && !runClosed} />
  }
  return <ToolRow part={part} streaming={streaming} runClosed={runClosed} />
}

/**
 * 思考行：shadcn 官方 Reasoning 模式（ui.shadcn.com/docs/ai-elements/base/reasoning）。
 * 一条 reasoning part 一行；文本到达前只渲染纯 TraceLine（无可展开内容）；
 * 流式中 open、结束 close（用户手动开关优先：open 未设置时跟随 running）。
 * 耗时用 chatcn use-chatcn-elapsed：流式中整秒滴答的活秒数（原版只在结束后给一次性值），
 * 停止冻结实测；历史消息无起点则 undefined 不显示。流式中无正文也照计时（确实在想），
 * 但停下且没正文不算完成、不显示——不把中断包装成「想完了」。
 * 展开区流式增高用 chatcn use-auto-height：只流式中量高，结束回自然高度（同值无跳动）。
 */
function ReasoningRow({ text, running }: { text: string; running: boolean }) {
  const t = useT()
  const [open, setOpen] = useState<boolean>()
  const { ms } = useElapsed({ running })
  const { innerRef, height } = useAutoHeight({ enabled: running })

  const line = (
    <TraceLine status={running ? 'running' : undefined} className="text-[13px]">
      <TraceIcon>
        {running ? <span aria-hidden className="size-1.5 rounded-full bg-current" /> : <CircleCheck className="size-3.5" />}
      </TraceIcon>
      <TraceTitle className="text-[13px]">{running ? t('ai:thinking') : t('ai:thinkingDone')}</TraceTitle>
      {ms != null && (running || text) && (
        <TraceDescription className="font-mono text-xs">
          {formatElapsedDuration(ms, { precise: !running })}
        </TraceDescription>
      )}
    </TraceLine>
  )

  if (!text) return line

  return (
    <TraceCollapsible open={open ?? running} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      {/* 思考内容也是 markdown（列表/加粗/代码常见）：与正文同一 Markdown 组件，字号继承容器 text-[13px] */}
      <TraceCollapsibleContent className="text-[13px] leading-5">
        <div style={{ height }} className="overflow-hidden transition-[height] duration-200 motion-reduce:transition-none">
          <div ref={innerRef}>
            <Markdown>{text}</Markdown>
          </div>
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/** JSON 高亮代码块：可解析 JSON 用 json 语法，否则 yaml 兜底（yaml 词法宽容，
 *  普通文本/错误信息也能正常着色）；高亮器加载前按纯文本先渲染。 */
function JsonCode({ text, maxH, label }: { text: string; maxH?: string; label?: string }) {
  const [lines, setLines] = useState<ReactNode[] | null>(null)
  useEffect(() => {
    let cancelled = false
    setLines(null)
    let lang = 'yaml'
    try {
      JSON.parse(text)
      lang = 'json'
    } catch {
      /* 非 JSON → yaml 兜底 */
    }
    void highlightCode(text, lang)
      .then(l => {
        if (!cancelled) setLines(l)
      })
      // F35-3:F25-P3 把加载失败改为「复位+重抛」,姊妹消费方 use-highlighted-code.ts:23
      // 有 catch,此处漏收——部署替换/弱网期每个代码块每次渲染一条 unhandledrejection
      .catch(() => {
        /* 高亮不可得:保持纯文本渲染,拒绝就地吞掉 */
      })
    return () => {
      cancelled = true
    }
  }, [text])
  return (
    <CodeBlock size="sm">
      {/* 标签进块内做表头（同一张卡），不再悬在块外——脱离的标签+块=两段式拼装感；
          复制钮（chatcn tool-call 同款能力）：长参数/结果可一键带走 */}
      <CodeBlockHeader>
        {label && (
          <CodeBlockTitle className="text-xs font-medium text-muted-foreground">{label}</CodeBlockTitle>
        )}
        <CodeBlockActions>
          <CodeBlockCopyButton value={text} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap className={maxH}>
        {lines == null ? (
          <CodeBlockLine>{text}</CodeBlockLine>
        ) : (
          lines.map((line, i) => <CodeBlockLine key={i}>{line}</CodeBlockLine>)
        )}
      </CodeBlockContent>
    </CodeBlock>
  )
}

export function CopyAnswer({ text }: { text: string }) {
  const t = useT()
  const [ok, setOk] = useState(false)
  const [err, setErr] = useState(false)
  // 受控定时器（Q1#13，对照 SecretValues 先例）：卸载后不残留 setOk，快连点不叠加多个回退帧
  const okT = useRef(0)
  useEffect(() => () => clearTimeout(okT.current), [])
  return (
    <Button
      variant="ghost"
      size="xs"
      className="w-fit gap-1 px-1.5 text-muted-foreground"
      onClick={() => {
        clipboardWrite(text)
          // F7-P3:两态互斥清场——曾共用 okT 且互不清除,1.2s 内二次点击结果不同时,
          // 本分支会清掉对方的复位定时器,按钮永久卡在错误态(先成后败=谎报「已复制」)
          .then(() => {
            setErr(false)
            setOk(true)
            clearTimeout(okT.current)
            okT.current = window.setTimeout(() => setOk(false), 1200)
          })
          .catch(() => {
            setOk(false)
            setErr(true)
            clearTimeout(okT.current)
            okT.current = window.setTimeout(() => setErr(false), 1200)
          })
      }}
    >
      {ok ? <Check className="size-3" /> : err ? <AlertCircle className="size-3 text-destructive" /> : <Copy className="size-3" />}
      {ok ? t('ui:copied') : err ? t('ui:copyFailed') : t('ui:copy')}
    </Button>
  )
}

/**
 * 把消息正文里的附件块（send() 按 ai:attachmentContent 模板拼的 `### {name}` + 围栏）
 * 拆出来单独成卡（chatcn file-card 场景）：50KB YAML 原样铺进气泡会把气泡撑到千行，
 * 拆卡后只留一张可展开的附件条。按当前语言模板的片段做正则锚（同 splitInjected 的
 * 模板前缀纪律）；内容里自带 ``` 围栏时非贪婪匹配会提前收卡，剩余部分留在正文里——
 * 宁可显示变丑也不丢内容。二进制附件行（无围栏）不匹配、保持原文本，一行不撑爆。
 */
export function splitAttachmentBlocks(
  body: string,
  tFn: (key: string) => string,
): { body: string; files: { name: string; content: string }[] } {
  const [pre, mid, post] = tFn('ai:attachmentContent').split('{name}').flatMap(s => s.split('{content}'))
  if (!pre || !mid || !post) return { body, files: [] }
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`${esc(pre)}(.+?)${esc(mid)}([\\s\\S]+?)${esc(post)}`, 'g')
  const files: { name: string; content: string }[] = []
  const stripped = body.replace(re, (_m, name: string, content: string) => {
    files.push({ name, content })
    return ''
  })
  return files.length ? { body: stripped.trimEnd(), files } : { body, files: [] }
}

/** 用户消息气泡里的附件卡：附件条 + 可展开内容（mono 预览，高度封顶滚动）。 */
export function AttachedFileCard({ name, content, dimmed = false }: { name: string; content: string; dimmed?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const lines = content.split('\n').length
  return (
    <Attachment size="sm" className={cn('max-w-full', dimmed && 'opacity-70')}>
      <AttachmentMedia>
        <FileText />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{name}</AttachmentTitle>
        <AttachmentDescription>{tf('ai:attachLines', { n: lines })}</AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction
          aria-expanded={open}
          aria-label={t('ai:attachToggle')}
          onClick={() => setOpen(o => !o)}
        >
          {open ? <ChevronUp /> : <ChevronDown />}
        </AttachmentAction>
      </AttachmentActions>
      {open && (
        <div className="w-full min-w-0">
          {/* 与注入行折叠附注同款 mono 预览（bg-muted 封顶滚动），不重复引入高亮器拖慢气泡 */}
          <pre className="max-h-40 overflow-auto rounded-sm bg-muted/60 px-2 py-1.5 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap text-muted-foreground">
            {content}
          </pre>
        </div>
      )}
    </Attachment>
  )
}

function ToolRow({ part, streaming, runClosed = false }: { part: ToolPart; streaming: boolean; runClosed?: boolean }) {
  const t = useT()
  // 服务端工具 part：type 为 tool-<name>（dynamic-tool 兜底）
  const name = part.type === 'dynamic-tool' ? part.toolName : part.type.slice('tool-'.length)
  const meta = toolMetaOf(name)
  const Icon = meta.icon
  const denied = part.state === 'output-denied'
  const approved = part.state === 'approval-responded'
  const done = part.state === 'output-available' || part.state === 'output-error' || denied
  // 断线失效 ≠ 执行失败（未作用于集群）：中性状态+短标直显于行标题，不混进红色失败堆
  const isStale = 'stale' in part && part.stale === true
  const failed = (part.state === 'output-error' || denied) && !isStale
  // 执行参数（part.input）：input-streaming 期间 JSON 不完整，只展示在展开区（完成时）
  const hasInput =
    part.input !== undefined &&
    part.input !== null &&
    (typeof part.input === 'string'
      ? part.input.length > 0
      : typeof part.input === 'object' && Object.keys(part.input).length > 0)
  const inputText = hasInput
    ? typeof part.input === 'string'
      ? part.input
      : JSON.stringify(part.input, null, 2)
    : ''
  // 同类调用连排(list_pods×2/get_pod×3)不展开无法区分查了谁：行内追加首个关键参数。
  // API 路径类参数只进副行（M6：主标题永远是中文友好名），截断值的完整内容收进 tooltip。
  const arg = (() => {
    if (!hasInput || typeof part.input !== 'object' || part.input === null) return ''
    const o = part.input as Record<string, unknown>
    const v = o.name ?? o.namespace ?? o.label_selector ?? o.container ?? Object.values(o).find(x => typeof x === 'string')
    return typeof v === 'string' ? v : ''
  })()
  const argHint = arg ? ` · ${arg.length > 24 ? `${arg.slice(0, 24)}…` : arg}` : ''

  if (approved) {
    // 已批准、等结果：审批续流（下一个 /chat 请求）会把 tool-output 流回本消息。
    // 续流失败（审批 TTL 过期 / 集群 403 / 会话丢失）时 part 永远停在 responded，
    // SDK 不提供回滚——挂起态如实给出自救口径（R2 P2-2），别伪装成"执行中"。
    return (
      <TraceLine status={streaming ? 'running' : 'pending'} className="text-[13px]">
        <TraceIcon>
          <Icon className="size-3.5" />
        </TraceIcon>
        <TraceTitle className="text-[13px]">{t(meta.label)}</TraceTitle>
        <TraceDescription className="font-mono text-xs text-muted-foreground">
          {name} · {streaming ? t('ai:approvedRunning') : t('ai:approvalStalled')}
        </TraceDescription>
      </TraceLine>
    )
  }

  if (!done) {
    // run 已收尾（停止/断流）而本步还没派发：它没执行过——中性「已停止」标（r7 M-1）。
    // 不标 stale 同族词：stale 专指断线/重启致服务端作废，这里的成因是本地 stop。
    const stopped = !streaming && runClosed
    return (
      <TraceLine status={streaming ? 'running' : stopped ? undefined : 'pending'} className="text-[13px]">
        <TraceIcon>
          <Icon className="size-3.5" />
        </TraceIcon>
        <TraceTitle className="text-[13px]">{t(meta.label)}</TraceTitle>
        <TraceDescription className="font-mono text-xs text-muted-foreground">
          {name}
          {stopped && ` · ${t('ai:stepStopped')}`}
        </TraceDescription>
      </TraceLine>
    )
  }

  // output-available / output-error / output-denied：行内「中文标题 + 工具名」，展开区看完整参数 + 结果（高亮）
  const body = denied
    ? t('ai:deniedBody')
    : failed
      ? part.errorText
      : typeof part.output === 'string'
        ? part.output
        : JSON.stringify(part.output, null, 2)
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine status={failed ? 'error' : undefined} className="text-[13px]">
          <TraceIcon>
            <Icon className="size-3.5" />
          </TraceIcon>
          <TraceTitle className="text-[13px]">{isStale ? tf('ai:staleLabel', { label: t(meta.label) }) : denied ? t('ai:denied') : failed ? tf('ai:failedLabel', { label: t(meta.label) }) : t(meta.label)}</TraceTitle>
          <TraceDescription className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={arg || undefined}>{name}{argHint}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="space-y-2">
        {inputText && <JsonCode text={inputText} maxH="max-h-40" label={t('ai:params')} />}
        {body ? (
          <JsonCode text={body} maxH="max-h-60" label={failed ? t('ai:error') : t('ai:result')} />
        ) : (
          <div className="text-[13px] text-muted-foreground">{t('ai:noOutput')}</div>
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/** 批准卡参数人话化：exec_pod 首行成「在 X 容器里执行」人话句、命令本体退 mono 副行
 *  （数组参数按 shell 引用回拼）；其余工具把高频项（命名空间/类型名/镜像/副本数）拼一句摘要。
 *  认不出可讲参数的输入返回 null → 卡片只剩折叠原始参数，绝不显示空当「没有参数」。 */
function humanizeParams(name: string, input: unknown): { line: string; sub?: string } | null {
  if (typeof input !== 'object' || input === null) return null
  const o = input as Record<string, unknown>
  const str = (k: string) => (typeof o[k] === 'string' && o[k] !== '' ? (o[k] as string) : '')
  // shell 引用：含空白的元素裹单引号（["sh","-c","ls -la"] → sh -c 'ls -la'），命令原样可读
  const cmd = Array.isArray(o.command)
    ? o.command
        .filter((x): x is string => typeof x === 'string')
        .map(p => (/\s/.test(p) ? `'${p.replace(/'/g, `'\\''`)}` : p))
        .join(' ')
    : ''
  const ns = str('ns') || str('namespace')
  if (name === 'exec_pod') {
    if (!cmd) return null
    const where = str('container')
      ? tf('ai:humanExecContainer', { container: str('container'), pod: str('pod') })
      : tf('ai:humanExecPod', { pod: str('pod') })
    return { line: [ns ? tf('ai:humanNs', { v: ns }) : '', where].filter(Boolean).join(' · '), sub: cmd }
  }
  const parts: string[] = []
  if (ns) parts.push(tf('ai:humanNs', { v: ns }))
  if (str('kind') && str('name')) parts.push(`${str('kind')} ${str('name')}`)
  else if (str('name')) parts.push(tf('ai:humanName', { v: str('name') }))
  if (str('pod')) parts.push(tf('ai:humanPod', { v: str('pod') }))
  if (str('image')) parts.push(tf('ai:humanImage', { v: str('image') }))
  if (str('chart')) parts.push(tf('ai:humanChart', { v: str('chart') }))
  if (typeof o.replicas === 'number') parts.push(tf('ai:humanReplicas', { v: o.replicas }))
  return parts.length > 0 ? { line: parts.join(' · ') } : null
}

/** action 参数的已知只读集：工具名 → 确定不改集群状态的 action 值。
 *  只收录参数形状里实证存在 action 且该 action 是纯读的项（rollout 的 status/history
 *  是 GET 快照；restart/undo/pause/resume 都是写，绝不收录）。
 *  泛型入口 k8s_get/k8s_request 不在列：普通 GET 已被后端 smart 门自动放行，能走到
 *  批准卡的只剩 secrets 这类敏感读取——走「敏感读」档措辞（见 isSensitiveReadIntent），
 *  既不谎称写，也不用无前提的「不会改动集群」淡化涉密这一事实。 */
const READ_ONLY_ACTIONS: Record<string, Record<string, true>> = {
  rollout: { status: true, history: true },
}

/** 读类工具集——后端 ai-exec/lib/permissions.js 同名常量 READ_TOOLS 的前端镜像
 *  （round-4 M1，两处注释互指防漂移；后端增删成员必须同步这里）。
 *  这些工具后端任何权限档都自动执行、本不弹卡；真弹到批准卡即 smart 门拦下的敏感
 *  形态（secrets 读取 / decodeSecret=true）→ 卡片走「敏感信息访问需要确认」措辞。
 *  泛型入口不在此列而是单独判定：k8s_get 天然 GET；k8s_request 仅 method==='GET'
 *  才算读（与后端 isAutoAllowedGenericRead 同判据）；rollout 的只读子动作走
 *  READ_ONLY_ACTIONS 降权档，不进敏感档。 */
const READ_TOOLS: Record<string, true> = {
  cluster_overview: true,
  top: true,
  list_pods: true,
  get_pod: true,
  pod_logs: true,
  list_events: true,
  list_deployments: true,
  helm_releases: true,
  node_view: true,
  diff_yaml: true,
  diagnose: true,
  inspect_report: true,
  wait_rollout: true,
}

/** 删类工具：不可逆的销毁动作，批准钮走 destructive 红色主钮且与拒绝钮拉开尺寸差
 *  （round-4 M1「删除类批准卡按钮加重」）。只收录整条删除语义的工具；scale 0/rollout undo
 *  等「可逆减配」不算。 */
const DELETE_TOOLS: Record<string, true> = {
  delete_resource: true,
  helm_uninstall: true,
}

// F30-P3:工具名来自流内 tool part(ai-exec ui-message.js 对模型 toolCall 名原样
// 透传,幻觉/注入可产 'constructor');TOOL_META['constructor'] 命中原型成员时
// `??` 兜底失效、meta.icon=undefined → <Icon/> createElement(undefined) throw。
// 兜底对象本就是设计内「任意外来名」通道,hasOwn 把它补严
function toolMetaOf(name: string): { icon: LucideIcon; label: string } {
  return Object.hasOwn(TOOL_META, name) ? TOOL_META[name]! : { icon: Wrench, label: name }
}

/** 新手A：批准卡标题下一行人话「这个动作对服务意味着什么」——后果语义，与 TOOL_META
 *  标签（动作名）互补。只收录真实会弹批准卡的写/执行工具里的高频 10 个；未收录工具
 *  不加新行，回落既有人话参数摘要（human.line）。措辞进 strings.ai.ts（ai:act* 键）。 */
const TOOL_ACTION_TEXT: Record<string, string> = {
  apply_yaml: 'ai:actApplyYaml',
  delete_resource: 'ai:actDeleteResource',
  scale: 'ai:actScale',
  patch_resource: 'ai:actPatchResource',
  rollout: 'ai:actRollout',
  drain: 'ai:actDrain',
  exec_pod: 'ai:actExecPod',
  k8s_request: 'ai:actK8sRequest',
  helm_upgrade: 'ai:actHelmUpgrade',
  helm_uninstall: 'ai:actHelmUninstall',
}

/** r7 新手A：rollout 的后果行按 action 取句，不再一句泛词套六种动作——undo 要答得出
 *  「回退到第几版、实例会不会重启」（旧版只在 JSON 参数里有 revision，人话行缺目标版本与
 *  重启后果）。undo 带 revision 参数时必显修订号；status/history（只读降权档）与未知
 *  action 回落泛句。导出供契约测试（MessageParts.test.ts）锁死动作→文案映射，组件内
 *  由 ApprovalRow 消费。 */
export function rolloutActionKey(input: unknown): string {
  if (typeof input !== 'object' || input === null) return 'ai:actRollout'
  const o = input as Record<string, unknown>
  switch (o.action) {
    case 'undo':
      return typeof o.revision === 'number' ? 'ai:actRolloutUndoRev' : 'ai:actRolloutUndo'
    case 'restart':
      return 'ai:actRolloutRestart'
    case 'pause':
      return 'ai:actRolloutPause'
    case 'resume':
      return 'ai:actRolloutResume'
    default:
      return 'ai:actRollout'
  }
}

/** 服务端支持 dryRun=All 预览的写工具集——后端 ai-exec/lib/permissions.js 同名常量
 *  DRY_RUN_TOOLS 的前端镜像（round-4 高#1，两处注释互指防漂移）。只有这里的工具，
 *  dryRun===true 才是「预览不生效」的实证；其余工具（exec_pod/helm_* 等）后端没有
 *  dryRun 通道，模型自带的 dryRun 字段会被直接忽略——按预览心态批准=直接执行，
 *  绝不可降权。后端集合变了必须同步这里，否则批准卡措辞与实际执行强度分岔。 */
const DRY_RUN_TOOLS: Record<string, true> = {
  apply_yaml: true,
  delete_resource: true,
  scale: true,
  patch_resource: true,
  rollout: true,
  drain: true,
  k8s_request: true,
}

/** secrets 目标判据（round-5 中#2）——后端 ai-exec/lib/permissions.js readOnlySubAction
 *  的 secrets 排除段的前端镜像（两处注释互指防漂移，后端改这里必须同步）：后端对
 *  「响应回显敏感面的 dryRun 预览」拒绝免批（Secret 预览响应含当前对象明文），前端若
 *  照旧降权，卡片就替后端把「涉密」拆台成「只读·不会改动集群」。三段判据逐一对齐：
 *  apiPath 段命中（hitsSecretsSegment 含编码等价类：%73ecrets/%63rets 还原、%2f 拼段、
 *  坏 % 序列解码失败保守判敏感）、kind=secret（小写归一）、apply_yaml 的 YAML 体内
 *  kind: Secret。导出仅供契约测试，组件内经 isReadOnlyIntent/isSensitiveReadIntent 消费。 */
function hitsSecretsSegment(apiPath: string): boolean {
  const raw = apiPath.split('?')[0] ?? ''
  if (raw.toLowerCase().split('/').includes('secrets')) return true
  try {
    return decodeURIComponent(raw).toLowerCase().split('/').includes('secrets')
  } catch {
    return true
  }
}

export function hitsSecretsIntent(name: string, input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  const o = input as Record<string, unknown>
  if (typeof o.apiPath === 'string' && hitsSecretsSegment(o.apiPath)) return true
  if (typeof o.kind === 'string' && o.kind.toLowerCase() === 'secret') return true
  // F13-P2 与后端 hitsSecretsTarget 同步:冒号前空格/JSON 流式/引号键全形态
  if (name === 'apply_yaml' && typeof o.yaml === 'string' && /["']?\bkind\b["']?\s*:\s*["']?Secret\b/.test(o.yaml)) return true
  return false
}

/** N1 批准卡降权判定：参数「确定不改集群」→ 卡片走只读措辞。
 *  两个证据源（宁保守勿误降，判不准一律维持写措辞）：
 *  - 工具属 DRY_RUN_TOOLS（后端实证有 dryRun=All 通道）且 dryRun===true；
 *    k8s_request 额外要求 method 属 PATCH/PUT/DELETE——与后端 readOnlySubAction 同判据
 *    （GET 走 smart 门含 secrets 拦截；POST 子资源的 dryRun 副作用不保证）；
 *  - action 属 READ_ONLY_ACTIONS 白名单。
 *  后端权限分级（ai-exec permissions.js）落地后此层作双保险保留。
 *  导出仅供契约测试（MessageParts.test.ts）直接喂参数，组件外无消费者。 */
export function isReadOnlyIntent(name: string, input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  const o = input as Record<string, unknown>
  if (DRY_RUN_TOOLS[name] === true && o.dryRun === true) {
    // 中#2：后端对命中 secrets 的 dryRun 拒绝免批（预览响应回显 Secret 明文）→ 前端
    // 同步不降权，交给 isSensitiveReadIntent 走敏感档
    if (hitsSecretsIntent(name, o)) return false
    if (name === 'k8s_request') {
      return o.method === 'PATCH' || o.method === 'PUT' || o.method === 'DELETE'
    }
    return true
  }
  const actions = READ_ONLY_ACTIONS[name]
  return actions != null && typeof o.action === 'string' && actions[o.action] === true
}

/** M1 批准卡第三档判据：读类工具到达批准卡 = 后端 smart 门拦下的敏感形态（secrets 段/
 *  decodeSecret=true）→ 标题「敏感信息访问需要确认」，别再套写措辞（「将直接生效于集群」
 *  对只读是谎话）。判据（宁保守勿误判，认不准一律维持写措辞）：
 *  - k8s_get 天然 GET，出现在批准卡只能是敏感读取 → 恒为真；
 *  - k8s_request 仅 method==='GET' 才算读（缺 method/POST/DELETE 维持写措辞，
 *    与后端 isAutoAllowedGenericRead 对 k8s_request 的判定同判据）；
 *  - READ_TOOLS 镜像成员防御性命中（后端本不该让其弹卡，一旦弹了写措辞必假）。
 *  rollout status/history 走 isReadOnlyIntent 降权档（先判），不在此重复。
 *  导出仅供契约测试（MessageParts.test.ts）直接喂参数，组件外无消费者。 */
export function isSensitiveReadIntent(name: string, input: unknown): boolean {
  // 中#2：dryRun 命中 secrets = 后端故意拒发免批弹的卡（apply/patch/delete/k8s_request
  // 写方法也算——对 Secret 的写预览响应回显当前对象明文）→ 同款敏感档措辞，不套写措辞拆台
  if (
    DRY_RUN_TOOLS[name] === true &&
    input != null &&
    typeof input === 'object' &&
    (input as Record<string, unknown>).dryRun === true &&
    hitsSecretsIntent(name, input)
  )
    return true
  if (name === 'k8s_get') return true
  if (name === 'k8s_request') {
    return input != null && typeof input === 'object' && 'method' in input && input.method === 'GET'
  }
  return READ_TOOLS[name] === true
}

/** 写确认批准卡（原生工具 part，state=approval-requested）：
 *  shadcn chat pattern：pending approval 是「提示」不是「活动」，渲染在 Trace 之外。
 *  批准/拒绝 → useChat 原生 addToolApprovalResponse（part 置 approval-responded）→
 *  sendAutomaticallyWhen 自动重发 /chat（approvals 续流请求，服务端 resolve 挂起的门）。
 *  历史消息里的同状态 part 已裁决完毕（output-*），不会走到这里。 */
export function ApprovalRow({
  part,
  onRespond,
  onAllowSession,
}: {
  part: ToolPart
  onRespond: (approvalId: string, approved: boolean, note?: string) => void
  /** 批准且本会话不再询问该工具（服务端登记会话级白名单）；无会话时不展示 */
  onAllowSession?: (approvalId: string, toolName: string) => void
}) {
  const t = useT()
  const [showNote, setShowNote] = useState(false)
  const [note, setNote] = useState('')
  // 原始参数折叠区：默认收起（人话首行已承载决策信息）；例外 1=YAML 主体（apply/patch 的预览
  // 即批准对象本身，收起等于盲批）默认展开；例外 2=词表外参数（human===null，人话行根本拼不出，
  // 原始参数是唯一决策信息，收起=盲批结构，低#5）默认展开；用户手动开合后以手动为准
  const [rawOpen, setRawOpen] = useState<boolean | null>(null)
  const name = part.type === 'dynamic-tool' ? part.toolName : part.type.slice('tool-'.length)
  const meta = toolMetaOf(name)
  const approvalId = 'state' in part && part.state === 'approval-requested' ? part.approval.id : undefined
  const inputText =
    part.input != null ? (typeof part.input === 'string' ? part.input : JSON.stringify(part.input, null, 2)) : ''
  // apply/patch 的主体是 YAML/JSON 文本，提出来裸渲染才是「预览」；其余工具走整体 JSON
  const rawBody = (() => {
    if (typeof part.input !== 'object' || part.input === null) return ''
    const o = part.input as Record<string, unknown>
    const v = o.yaml ?? o.manifest ?? o.patch
    return typeof v === 'string' ? v : ''
  })()
  const human = humanizeParams(name, part.input)
  const readOnly = isReadOnlyIntent(name, part.input)
  // 三档措辞（round-4 M1）：dryRun/只读动作降权档 → 读类工具弹卡=敏感读档 → 其余写档
  const sensitive = !readOnly && isSensitiveReadIntent(name, part.input)
  const destructive = DELETE_TOOLS[name] === true
  // 后果行人话（r7 新手A：rollout 按 action 分句，undo 带 revision 必显修订号）
  // F30-P3:TOOL_ACTION_TEXT 同款原型链——命中时 actionKey=函数,`actionKey != null`
  // 为真、t(函数) 原样回传直渲 throw。DELETE_TOOLS 的 `=== true` 判据原型成员天然
  // 落 false,不改
  const actionKey = name === 'rollout' ? rolloutActionKey(part.input) : Object.hasOwn(TOOL_ACTION_TEXT, name) ? TOOL_ACTION_TEXT[name] : undefined
  const actionText =
    actionKey === 'ai:actRolloutUndoRev'
      ? tf('ai:actRolloutUndoRev', { r: String((part.input as { revision?: number } | null)?.revision) })
      : actionKey != null
        ? t(actionKey)
        : null
  const rawShown = rawOpen ?? (rawBody !== '' || human === null)
  return (
    <Item
      variant="outline"
      role="status"
      className="w-full flex-nowrap flex-col items-stretch gap-2 bg-muted/40"
    >
      <div className="flex items-start gap-2.5">
        <ItemMedia variant="icon" className={cn('shrink-0 self-start pt-0.5', readOnly ? 'text-muted-foreground' : 'text-caution')}>
          <ShieldAlert className="size-4" />
        </ItemMedia>
        <ItemContent className="min-w-0 gap-1">
          <ItemTitle className="w-auto line-clamp-none text-[13px]">
            {t(readOnly ? 'ai:approvalTitleReadonly' : sensitive ? 'ai:approvalTitleSensitive' : 'ai:approvalTitle')}{t(meta.label)}
            <code className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">{name}</code>
          </ItemTitle>
          {/* 新手A：标题下一行「这动作对服务意味着什么」（后果人话）；词表外工具不加行，
              回落下方既有参数摘要 */}
          {actionText != null && <p className="text-xs leading-5 text-muted-foreground">{actionText}</p>}
          {/* 人话首行：exec_pod「在 X 容器里执行：」+ 命令 mono 副行；其余工具高频项摘要。
              原始 JSON 收进折叠区（YAML 主体默认展开，见 rawShown 注释） */}
          {human && (
            <p className="text-[13px] leading-5">
              {human.line}
              {human.sub && (
                <code className="mt-0.5 block max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-muted/60 px-2 py-1 font-mono text-xs text-muted-foreground">
                  {human.sub}
                </code>
              )}
            </p>
          )}
          {(rawBody || inputText) && (
            <>
              <button
                type="button"
                aria-expanded={rawShown}
                onClick={() => setRawOpen(!rawShown)}
                className="w-fit text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground"
              >
                {rawShown ? t('ai:rawParamsHide') : t('ai:rawParamsShow')}
              </button>
              {rawShown && <JsonCode text={rawBody || inputText} maxH="max-h-40" />}
            </>
          )}
          <ItemDescription className="text-xs">
            {t(readOnly ? 'ai:approvalReadonlyNote' : sensitive ? 'ai:approvalSensitiveNote' : 'ai:approvalWarning')}
          </ItemDescription>
        </ItemContent>
      </div>
      {/* M5 收敛：主钮只留「拒绝 / 批准执行」两枚等宽钮（一屏一次点击决策）；
          「拒绝并说明」「批准同类免问」降为文字链，语义全部收进各自 tooltip。 */}
      <ItemActions className="w-full flex-col items-stretch gap-1.5">
        {showNote ? (
          // 拒绝理由是值班决策的一半：回灌模型（不再重提同一写）+ 进审计（回看可查「AI 提了什么、人否了什么」）
          <div className="flex w-full items-center gap-1.5">
            <Input
              autoFocus
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('ai:denyNotePh')}
              maxLength={200}
              className="h-6 min-w-0 flex-1 text-xs"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && approvalId) onRespond(approvalId, false, note.trim() || undefined)
                if (e.key === 'Escape') {
                  // 只收这一段理由，不退整个 dock：阻止冒泡到 FAB 的全局 Esc（其 defaultPrevented 守卫正是为此准备）
                  e.preventDefault()
                  e.stopPropagation()
                  setShowNote(false)
                }
              }}
            />
            <Button size="sm" disabled={!approvalId} onClick={() => approvalId && onRespond(approvalId, false, note.trim() || undefined)}>
              {t('ai:deny')}
            </Button>
            <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setShowNote(false)}>
              {t('ai:close')}
            </Button>
          </div>
        ) : (
          <TooltipProvider delayDuration={300}>
            {/* 新手A 去诱导：非破坏卡「批准执行」不再用黑底主钮——等宽双钮同为 outline、
                与「拒绝」同权重（主钮强调等于替用户预选答案）。删类卡（删除/卸载）维持
                红主钮+尺寸差：那是警示不是诱导（round-4 M1 语义保留）。 */}
            {destructive ? (
              <div className="flex w-full items-center gap-2">
                <Button size="xs" variant="outline" className="shrink-0 px-3" disabled={!approvalId} onClick={() => approvalId && onRespond(approvalId, false)}>
                  {t('ai:deny')}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  className="min-w-0 flex-1 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  disabled={!approvalId}
                  onClick={() => approvalId && onRespond(approvalId, true)}
                >
                  {t('ai:approve')}
                </Button>
              </div>
            ) : (
              <div className="grid w-full grid-cols-2 gap-2">
                <Button size="sm" variant="outline" className="w-full" disabled={!approvalId} onClick={() => approvalId && onRespond(approvalId, false)}>
                  {t('ai:deny')}
                </Button>
                <Button size="sm" variant="outline" className="w-full" disabled={!approvalId} onClick={() => approvalId && onRespond(approvalId, true)}>
                  {t('ai:approve')}
                </Button>
              </div>
            )}
            <div className="flex w-full flex-wrap items-center justify-end gap-x-4 gap-y-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="xs"
                    variant="link"
                    className="h-auto p-0 text-xs font-normal text-muted-foreground"
                    disabled={!approvalId}
                    onClick={() => setShowNote(true)}
                  >
                    {t('ai:denyWithNote')}
                  </Button>
                </TooltipTrigger>
                <TooltipContent className="max-w-60">{t('ai:denyWithNoteHint')}</TooltipContent>
              </Tooltip>
              {onAllowSession && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      size="xs"
                      variant="link"
                      className="h-auto p-0 text-xs font-normal text-muted-foreground"
                      disabled={!approvalId}
                      onClick={() => approvalId && onAllowSession(approvalId, name)}
                    >
                      {t('ai:approveSession')}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-60">{t('ai:approveSessionHint')}</TooltipContent>
                </Tooltip>
              )}
            </div>
            {/* r6 新手A：短词钮「批准并记住」的作用域约束必须入卡——外行不悬停 tooltip，
                而「同类不再问」式长标签读起来像交闸；一句白话讲清有效范围与失效条件 */}
            {onAllowSession && (
              <p className="w-full text-[11px] leading-4 text-muted-foreground">{t('ai:approveSessionNote')}</p>
            )}
          </TooltipProvider>
        )}
      </ItemActions>
    </Item>
  )
}

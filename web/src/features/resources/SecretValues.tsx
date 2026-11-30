// Secret/ConfigMap 详情的数据卡（同一套行渲染）：
//   SecretValues  —— Secret data 各键 base64 → 文本，默认掩码、只在本地解码；
//   ConfigMapValues —— ConfigMap data 明文（默认可见不掩码）、binaryData 按字节数，读值不必进编辑弹窗。
// 只做纯文本视图：不解剖 .dockerconfigjson / tls.crt 之类的特殊结构（要看原文去 YAML tab）。
// 安全：解码值只存在于组件内存，绝不写 console、绝不进 URL/query。
import type { ReactNode } from 'react'
import { Check, Copy, Eye, EyeOff } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { tf, useT } from '@/i18n'
import { cn } from '@/lib/utils'
import { clipboardWrite } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

/** 展开态最多渲染的字符数：证书/CA 包动辄几 KB，全量塞进 DOM 没必要，完整值走复制按钮 */
const MAX_SHOWN = 500

/** ConfigMap 概览长值的单行截断宽度（与 Annotations 卡的 160 字口径一致，title 挂全文） */
const MAX_CELL = 160

type Decoded =
  | { state: 'text'; text: string; bytes: number }
  | { state: 'binary'; raw: string; bytes: number }
  | { state: 'invalid'; text: string }
  | { state: 'empty' }

/**
 * base64 → 文本。atob 得到的是 binary string，必须逐字节转 Uint8Array 再按 UTF-8 解码，
 * 否则非 ASCII（中文密码、UTF-8 token）会乱码。含 NUL，或替换符/控制字符占比过高，
 * 判为二进制（只报字节数、禁止展开）；atob 抛错判为非法 base64（退回显示原文）。
 */
function decodeValue(raw: unknown): Decoded {
  if (typeof raw !== 'string' || raw === '') return { state: 'empty' }
  let bin: string
  try {
    bin = atob(raw)
  } catch {
    return { state: 'invalid', text: raw }
  }
  const buf = Uint8Array.from(bin, c => c.charCodeAt(0))
  if (buf.includes(0)) return { state: 'binary', raw, bytes: buf.length }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf)
  let bad = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    // U+FFFD（非法 UTF-8 序列）+ 除 \t\n\r 外的 C0/C1 控制字符
    if (cp === 0xfffd || (cp < 32 && cp !== 9 && cp !== 10 && cp !== 13) || (cp >= 0x7f && cp <= 0x9f)) bad++
  }
  // 双条件：少量 U+FFFD 不算二进制（正常文本里也可能混一个），成规模的乱码才判二进制
  if (bad >= 3 && bad / text.length > 0.1) return { state: 'binary', raw, bytes: buf.length }
  return { state: 'text', text, bytes: buf.length }
}

// ---------- 公共行渲染（Secret 掩码行 / ConfigMap 明文行共用骨架与复制逻辑） ----------

/** 数据卡通用行：key（等宽）| 值槽位 | 动作列（可选展开切换 + 复制）。复制反馈 2s 自动复位 */
function ValueRow({
  name,
  copyText,
  copyDisabled = false,
  actions,
  children,
}: {
  name: string
  /** 复制内容（Secret 二进制行 = 原始 base64，等价 kubectl -o jsonpath） */
  copyText: string
  copyDisabled?: boolean
  /** 复制钮之前的动作（Secret 的眼睛切换） */
  actions?: ReactNode
  /** 值显示槽位 */
  children: ReactNode
}) {
  const t = useT()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const doCopy = useCallback(() => {
    clipboardWrite(copyText)
      .then(() => {
        setCopied(true)
        toast.success(tf('sec:copiedKey', { key: name }))
      })
      .catch(() => toast.error(t('sec:copyFailed')))
  }, [copyText, name, t])

  return (
    <div className="grid grid-cols-[minmax(0,200px)_minmax(0,1fr)_auto] items-start gap-2 text-[13px]">
      <span className="truncate font-mono text-muted-foreground" title={name}>
        {name}
      </span>
      <div className="min-w-0">{children}</div>
      <div className="flex shrink-0 items-center gap-0.5">
        {actions}
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={copied ? t('sec:copied') : t('sec:copy')}
          title={copied ? t('sec:copied') : t('sec:copy')}
          disabled={copyDisabled}
          onClick={doCopy}
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </div>
    </div>
  )
}

// ---------- Secret ----------

export function SecretValues({ obj }: { obj: Record<string, unknown> }) {
  const t = useT()
  // obj 是 YAML parse 的任意对象，kind 需显式收窄后才能比较
  const kind = typeof obj.kind === 'string' ? obj.kind : ''
  // useMemo 必须在 kind 早退之前：切换资源时同一挂载点的 hook 数量不能变
  const rows = useMemo<{ key: string; decoded: Decoded }[]>(() => {
    if (kind !== 'Secret') return []
    const data = (obj.data as Record<string, unknown> | undefined) ?? {}
    return Object.entries(data).map(([key, value]) => ({ key, decoded: decodeValue(value) }))
  }, [obj, kind])
  if (kind !== 'Secret') return null

  return (
    <Card>
      <CardContent className="pt-3">
        <div className="mb-2 text-[13px] font-medium text-muted-foreground">{tf('sec:dataKeys', { n: rows.length })}</div>
        <div className="mb-2 text-xs text-muted-foreground">{t('sec:localOnlyNote')}</div>
        {rows.length === 0 ? (
          <div className="text-[13px] text-muted-foreground">{t('sec:noData')}</div>
        ) : (
          <div className="max-h-96 space-y-1.5 overflow-auto">
            {rows.map(r => (
              <SecretRow key={r.key} name={r.key} decoded={r.decoded} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** 单行：值默认掩码，展开/掩码切换 + 复制。展开态是本地 state，不落 URL 也不高亮可搜索 */
function SecretRow({ name, decoded }: { name: string; decoded: Decoded }) {
  const t = useT()
  const [revealed, setRevealed] = useState(false)

  // 掩码只露前 4 字符；≤4 字符的短值一个明文字符都不给（掩码本身就泄露全部）
  const full = decoded.state === 'text' || decoded.state === 'invalid' ? decoded.text : ''
  const mask = full.length > 4 ? `${full.slice(0, 4)}●●●` : '●●●'
  const shown = revealed ? full.slice(0, MAX_SHOWN) : mask
  const canReveal = decoded.state === 'text' || decoded.state === 'invalid'
  const truncated = revealed && full.length > MAX_SHOWN
  // 二进制行不给展开但可复制，复制的是原始 base64（等价 kubectl -o jsonpath）
  const copyText = decoded.state === 'binary' ? decoded.raw : full

  return (
    <ValueRow name={name} copyText={copyText} copyDisabled={decoded.state === 'empty'}
      actions={
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={revealed ? t('sec:hide') : t('sec:show')}
          title={revealed ? t('sec:hide') : t('sec:show')}
          disabled={!canReveal}
          onClick={() => setRevealed(v => !v)}
        >
          {revealed ? <EyeOff /> : <Eye />}
        </Button>
      }
    >
      {decoded.state === 'empty' && <span className="text-muted-foreground">{t('sec:emptyValue')}</span>}
      {decoded.state === 'binary' && (
        <span className="text-muted-foreground" title={t('sec:binary')}>
          {tf('sec:byteCount', { n: decoded.bytes })} · {t('sec:binary')}
        </span>
      )}
      {canReveal && (
        <span className={cn('break-all font-mono', revealed && 'whitespace-pre-wrap')}>
          {shown}
          {truncated && '…'}
        </span>
      )}
      {truncated && (
        <div className="mt-0.5 text-xs text-muted-foreground">{tf('sec:truncated', { n: MAX_SHOWN })}</div>
      )}
      {decoded.state === 'invalid' && (
        <div className="mt-0.5 text-xs text-muted-foreground">{t('sec:decodeFailed')}</div>
      )}
    </ValueRow>
  )
}

// ---------- ConfigMap ----------

/**
 * ConfigMap 概览数据卡（与 Secret 解码卡对称，P0#2）：读值不再需要进「编辑键值」弹窗。
 * 默认可见不掩码（data 本就是明文）；长值单行截断 + title 全文 + 复制取全量；
 * binaryData 键不展开内容，按 kv:binaryBytes 口径报字节数（与编辑器只读行同源）。
 */
export function ConfigMapValues({ obj }: { obj: Record<string, unknown> }) {
  const t = useT()
  const kind = typeof obj.kind === 'string' ? obj.kind : ''
  // useMemo 在 kind 早退之前（hook 数量恒定，同 SecretValues）
  const rows = useMemo<{ key: string; text?: string; raw?: string; bytes?: number | null }[]>(() => {
    if (kind !== 'ConfigMap') return []
    const out: { key: string; text?: string; raw?: string; bytes?: number | null }[] = []
    const strEntries = (v: unknown) =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string')
        : []
    for (const [key, text] of strEntries(obj.data)) out.push({ key, text })
    for (const [key, raw] of strEntries(obj.binaryData)) {
      let bytes: number | null = null
      try {
        bytes = atob(raw).length
      } catch {
        /* 非法 base64：不报字节数（显示 —），复制仍给原文 */
      }
      out.push({ key, raw, bytes })
    }
    return out
  }, [obj, kind])
  if (kind !== 'ConfigMap') return null

  return (
    <Card>
      <CardContent className="pt-3">
        <div className="mb-2 text-[13px] font-medium text-muted-foreground">{tf('sec:dataKeys', { n: rows.length })}</div>
        {rows.length === 0 ? (
          <div className="text-[13px] text-muted-foreground">{t('sec:noDataCm')}</div>
        ) : (
          <div className="max-h-96 space-y-1.5 overflow-auto">
            {rows.map(r =>
              r.raw !== undefined ? (
                <BinaryValueRow key={r.key} name={r.key} raw={r.raw} bytes={r.bytes ?? null} />
              ) : (
                <DataValueRow key={r.key} name={r.key} text={r.text ?? ''} />
              ),
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** 明文行：单行截断 160 字 + title 全文；复制永远给完整值（含被折行的多行值） */
function DataValueRow({ name, text }: { name: string; text: string }) {
  const t = useT()
  return (
    <ValueRow name={name} copyText={text} copyDisabled={text === ''}>
      {text === '' ? (
        <span className="text-muted-foreground">{t('sec:emptyValue')}</span>
      ) : (
        <span className="truncate font-mono" title={text}>
          {text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}…` : text}
        </span>
      )}
    </ValueRow>
  )
}

/** binaryData 行：不展开内容，字节数走 kv:binaryBytes 口径；复制给原始 base64 */
function BinaryValueRow({ name, raw, bytes }: { name: string; raw: string; bytes: number | null }) {
  const t = useT()
  return (
    <ValueRow name={name} copyText={raw}>
      <span className="text-muted-foreground" title={t('sec:binary')}>
        {bytes != null ? tf('kv:binaryBytes', { n: bytes }) : '—'} · {t('sec:binary')}
      </span>
    </ValueRow>
  )
}

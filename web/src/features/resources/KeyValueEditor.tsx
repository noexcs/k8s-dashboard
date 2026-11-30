// ConfigMap/Secret 键值编辑器：两者结构同构（data 是 string→string map），做成同一个表格表单。
// 形态照抄 NetworkPolicyEditor：自带触发按钮（kind 非 ConfigMap/Secret → 渲染 null，调用方免判）、
// Dialog 内行编辑 + 底部折叠只读 YAML 预览、编辑保存 = GET 最新对象 merge 后 PUT（409 提示重开）。
// 语义要点：
//   - ConfigMap 的 data 就是明文，直接编辑；Secret 的 data 是 base64（必填合法），编辑时解码回填，
//     提交走 stringData —— 服务端自动 base64 合入 data，避免前端自己编码出错；
//   - PUT 是整体替换：Secret 只写 stringData、data 仅带「解码不了必须原样保留」的条目，
//     这样表格里删掉的键才真的被删（若把旧 data 整个带过，删掉的键会复活）；
//   - binaryData（ConfigMap 常见）与 Secret 里解不出文本的条目（证书 DER、gzip、非法 base64）
//     表单表达不了 → 只读行（key + 字节数），保存时原样带过不丢；
//   - 除 data/binaryData/stringData 外的所有字段（type、labels、annotations、immutable…）
//     从服务端最新对象原样 merge，表单不碰不丢；
//   - immutable=true 的资源 API 上就拒改，编辑无意义 → 触发按钮禁用并说明要先删重建。
import { useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ChevronDown, FileText, Lock, Loader2, Plus, X } from 'lucide-react'
import { stringify } from 'yaml'
import { toast } from 'sonner'
import { ApiError, get, putObject } from '@/api/client'
import type { K8sObject } from '@/api/types'
import { tf, useT } from '@/i18n'
import { usePermissions, type PermissionCheck } from '@/hooks/usePermissions'
import { itemPath, RESOURCE_MAP } from '@/resources/registry'
import type { ConfigConsumer, ConfigConsumersState } from './ConfigConsumers'
import { ROLLOUT_RESTARTABLE, restartWorkloadRollout } from './WorkloadActions'
import { GatedButton } from '@/components/GatedButton'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

// ---------- 常量与解析模型 ----------

const CM_DEF = { group: '', version: 'v1', resource: 'configmaps', scope: 'namespaced' } as const
const SECRET_DEF = { group: '', version: 'v1', resource: 'secrets', scope: 'namespaced' } as const
/** RFC1123 label：ConfigMap/Secret 的键名规则（长度上限 63 另判） */
const KEY_RE = /^[-._a-zA-Z][-._a-zA-Z0-9]*$/
const KEY_MAX = 63
/** textarea 自适应行数上下限：单行值也留 2 行方便贴多行，超长值内部滚动 */
const MIN_ROWS = 2
const MAX_ROWS = 16

/** 可编辑行：ConfigMap = data 明文；Secret = data 解码出的文本（提交进 stringData） */
interface KvRow {
  id: number
  key: string
  value: string
}
/** 只读行：表单表达不了的条目（binaryData / Secret 里解不出文本的 data），保存时按 raw 原样带过 */
interface RoRow {
  key: string
  /** 写回时的原始值（Secret 只读行 = 原 base64，绝不重新编码，避免往返损坏） */
  raw: string
  /** 解码后字节数；非法 base64 无法计算 → null（不显示字节数） */
  bytes: number | null
}

let rowSeq = 1
const newRow = (key = '', value = ''): KvRow => ({ id: rowSeq++, key, value })

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const strMap = (v: unknown): [string, string][] =>
  Object.entries(asRecord(v) ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string')

/**
 * Secret data 值 → 可编辑文本；解不出（非法 base64 / 二进制）返回 null 转只读行。
 * 解码思路同 SecretValues：atob 得 binary string，必须逐字节转 Uint8Array 再 UTF-8 解码，
 * 否则中文密码这类非 ASCII 值会乱码；含 NUL 或控制字符/U+FFFD 成规模判二进制。
 */
function decodeText(raw: string): { text: string; bytes: number } | { bytes: number | null } {
  if (raw === '') return { text: '', bytes: 0 }
  let bin: string
  try {
    bin = atob(raw)
  } catch {
    return { bytes: null }
  }
  const buf = Uint8Array.from(bin, c => c.charCodeAt(0))
  if (buf.includes(0)) return { bytes: buf.length }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf)
  let bad = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    // U+FFFD（非法 UTF-8 序列）+ 除 \t\n\r 外的 C0/C1 控制字符
    if (cp === 0xfffd || (cp < 32 && cp !== 9 && cp !== 10 && cp !== 13) || (cp >= 0x7f && cp <= 0x9f)) bad++
  }
  // F5-P3:分块重写时曾删掉双条件闸,往返校验不覆盖它——无损 UTF-8 的控制字符流
  // (0x0D 被 textarea 归一成 LF,保存即静默改写原字节)从只读转成可编辑。恢复于往返校验之前
  if (bad >= 3 && bad / text.length > 0.1) return { bytes: buf.length }
  // F6-P2:CR 不进 bad 计数(合法文本组件常有 CRLF),往返校验也过——但 textarea 的
  // value 净化把 CR/CRLF 归一成 LF,编辑弹窗「不动内容直接保存」即静默抹掉所有 \r。
  // 含 CR 的值转只读行(raw 原样带过),注释点名的场景到这里才算真覆盖
  if (text.includes('\r')) return { bytes: buf.length }
  // 往返校验兜底（F3-P3）：1-2 个坏字节的短值过得了双条件，但解码已损失——
  // 保存走 stringData 重新编码，原字节被 U+FFFD 改写（下次以 Pod 拉取认证失败才暴露）。
  // 重新编码与原 base64 不一致 ⇒ 有损 ⇒ 转只读行（raw 原样带过，绝不重新编码）。
  // 分块累积（F4-P2）：整体 String.fromCharCode(...bytes) 在 >~120KB 值上爆
  // RangeError（实参上限），点「编辑」直接静默失效；分块口径同 api/exec.ts:107
  const bytes = new TextEncoder().encode(text)
  let bin2 = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin2 += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  if (btoa(bin2) !== raw) return { bytes: buf.length }
  return { text, bytes: buf.length }
}

/** obj → 可编辑行 + 只读行（Secret 的 stringData 若存在按写端语义覆盖同名 data 键） */
function parseObj(kind: 'ConfigMap' | 'Secret', obj: Record<string, unknown>): { rows: KvRow[]; roData: RoRow[]; roBinary: RoRow[] } {
  const binary: RoRow[] = strMap(obj.binaryData).map(([key, raw]) => {
    let bytes: number | null = null
    try {
      bytes = atob(raw).length
    } catch {
      /* 服务端不会产出非法 base64，防御性留 null */
    }
    return { key, raw, bytes }
  })
  if (kind === 'ConfigMap') {
    // F23-P3:含 CR 的值转只读行——textarea 值净化把 CRLF 归一成 LF,编辑后
    // 保存静默抹掉 \r(Windows 作者配置常见);口径同 Secret 路径 F6-P2,
    // raw=明文原样带回(buildBody 合回 data)
    const rows: KvRow[] = []
    const roData: RoRow[] = []
    for (const [key, value] of strMap(obj.data)) {
      if (value.includes('\r')) roData.push({ key, raw: value, bytes: new TextEncoder().encode(value).length })
      else rows.push(newRow(key, value))
    }
    return { rows, roData, roBinary: binary }
  }
  const rows: KvRow[] = []
  const roData: RoRow[] = []
  for (const [key, raw] of strMap(obj.data)) {
    const d = decodeText(raw)
    if ('text' in d) rows.push(newRow(key, d.text))
    else roData.push({ key, raw, bytes: d.bytes })
  }
  const sd = new Map(strMap(obj.stringData))
  for (const r of rows) {
    if (sd.has(r.key)) {
      r.value = sd.get(r.key)!
      sd.delete(r.key)
    }
  }
  // stringData 独有的键（正常读回不会出现，防御刚 POST 未刷新的对象）追加为可编辑行
  for (const [key, value] of sd) rows.push(newRow(key, value))
  return { rows, roData, roBinary: binary }
}

/** 当前行 + 只读行 → 合并进基准对象后的请求体（PUT 整体替换，其余字段由 base 原样带过） */
function buildBody(
  base: Record<string, unknown>,
  kind: 'ConfigMap' | 'Secret',
  rows: KvRow[],
  roData: RoRow[],
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...base }
  const editable = rows.map(r => ({ key: r.key.trim(), value: r.value })).filter(r => !(r.key === '' && r.value === '')) // 全空行 = 占位行，跳过
  // F31-P3:null 原型——键名恰为 '__proto__' 时 {} 表的赋值命中 Object.prototype setter
  // 被静默丢弃(ConfigMap 键规则允许该名字),PUT 整体替换=该键真删且无报错。
  // F24-P2 修了 hasOwn 读侧,这是赋值写侧的另一半
  const data: Record<string, string> = Object.create(null)
  for (const r of editable) data[r.key] = r.value
  if (kind === 'ConfigMap') {
    // data 由表单完全表达：有行或原本就有 data（表达「清空」意图）才写；stringData 从不写
    // F23-P3:只读的 CR 值原样合回(键不覆盖用户编辑行),否则编辑保存即丢行
    // F24-P2:裸 in 命中 Object.prototype——键名恰为 constructor/toString 等的
    // CR 值行合回被跳过,PUT 整体替换=该键静默删除(比原缺陷更重);hasOwn 同
    // ca9cf7f format.ts 堵 '1constructor' 的纪律
    for (const r of roData) if (!Object.hasOwn(data, r.key)) data[r.key] = r.raw
    if (editable.length > 0 || base.data !== undefined || roData.length > 0) body.data = data
    else delete body.data
    delete body.stringData
  } else {
    // Secret：明文走 stringData（服务端转 base64 合入 data）；data 只保留解码不了的条目 ——
    // 若把旧 data 整个带过，表格里删掉的键会被旧值复活
    if (editable.length > 0) body.stringData = data
    else delete body.stringData
    if (roData.length > 0) body.data = Object.fromEntries(roData.map(r => [r.key, r.raw]))
    else delete body.data
  }
  // binaryData 表单只读，存在即原样带过
  if (base.binaryData === undefined) delete body.binaryData
  return body
}

// ---------- 主组件 ----------

export function KeyValueEditor({
  cluster,
  ns,
  name,
  obj,
  allowed,
  reason,
  consumers,
}: {
  cluster: string
  ns: string
  /** 对象名（仅编辑既有对象，无新建模式） */
  name: string
  /** ConfigMap/Secret 裸对象；其他 kind → 组件渲染 null */
  obj: Record<string, unknown>
  allowed: boolean
  /** 禁用原因点名文案（调用方 deniedReason 派生） */
  reason?: string
  /** 消费者索引（详情页传入）：保存确认追加「env 需重启 / 卷走 kubelet 同步」后果行；缺省=不提示 */
  consumers?: ConfigConsumersState
}) {
  const t = useT()
  const queryClient = useQueryClient()
  const kind = obj.kind === 'ConfigMap' || obj.kind === 'Secret' ? obj.kind : null
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [rows, setRows] = useState<KvRow[]>([])
  const [roData, setRoData] = useState<RoRow[]>([])
  const [roBinary, setRoBinary] = useState<RoRow[]>([])

  // immutable 资源 PUT 必被 API 拒绝（要先删重建），禁用入口而不是让用户撞 422
  const immutable = obj.immutable === true
  const def = kind === 'Secret' ? SECRET_DEF : CM_DEF
  const path = itemPath(def, ns, name)

  // 打开瞬间才回填（不用 effect 跟随 obj 身份变化）：编辑中途 watch/refetch 不能把用户已改的表单冲掉
  const baseRvRef = useRef('')
  const openEditor = () => {
    if (!kind) return
    const parsed = parseObj(kind, obj)
    setRows(parsed.rows)
    setRoData(parsed.roData)
    setRoBinary(parsed.roBinary)
    // 乐观锁凭据=表单数据所属版本的 RV（F3-P2）：save 时现取的最新 RV 会让 PUT 永远成功，
    // 并发编辑的后写者静默回退先写者的键，isConflict 分支不可达
    baseRvRef.current = (obj.metadata as { resourceVersion?: string } | undefined)?.resourceVersion ?? ''
    setConfirm(false)
    setOpen(true)
  }

  const errors = useMemo(() => {
    // 查重按 trim 后的键名：与写回（buildBody 同样 trim）保持同一口径
    const roKeys = new Set([...roData, ...roBinary].map(r => r.key))
    const list: string[] = []
    const count = new Map<string, number>()
    for (const r of rows) {
      const key = r.key.trim()
      if (key === '') {
        // 空键但有值 = 半填的行，必须提示；全空行按「添加条目」占位处理
        if (r.value !== '') list.push(t('kv:keyRequired'))
        continue
      }
      if (!KEY_RE.test(key) || key.length > KEY_MAX) {
        list.push(`${t('kv:keyInvalid')} (${key})`)
        continue
      }
      count.set(key, (count.get(key) ?? 0) + 1)
      // 与只读键同名 = 写回时会被只读原值顶掉/422，就地报错
      if (roKeys.has(key)) list.push(tf('kv:keyDuplicate', { key }))
    }
    for (const [key, n] of count) if (n > 1) list.push(tf('kv:keyDuplicate', { key }))
    return [...new Set(list)]
  }, [rows, roData, roBinary, t])

  // 只读 YAML 预览：与表格实时同步，所见即将要 PUT 的 body（status 是只读汇总字段，不显示也不回传）
  const yamlText = useMemo(() => {
    if (!kind) return ''
    const base = { ...obj }
    delete base.status
    return stringify(buildBody(base, kind, rows, roData), { lineWidth: 0 })
  }, [kind, obj, rows, roData])

  // P2-2 保存后的「重启引用方」快捷动作：确认弹窗已言明 env 不重启不生效，此前用户
  // 得逐个进消费者手动重启（N 引用方 = 4N+ 击）。只收 ROLLOUT_RESTARTABLE kind（既有
  // 滚动重启原语适用的 D/STS/DS）；裸 Pod/CronJob 等滚动语义不适用的 kind 不进名单。
  // 数据未到/失败（impactReady=false 同口径）不提任何引用方数字，动作自然不显示。
  const restartTargets = useMemo<ConfigConsumer[]>(() => {
    if (!kind || !consumers || consumers.loading || consumers.error !== null) return []
    return consumers.workloads.filter(w => ROLLOUT_RESTARTABLE[w.kind] === true && RESOURCE_MAP[w.kind] !== undefined)
  }, [kind, consumers])
  // 逐个消费的权限判定：patch 本 kind（restartedAt 注解写回本体的 RBAC 真身，
  // 同 WorkloadActions.checks[4] 口径）。kind 集合按实际引用方生成，无引用零请求
  const restartChecks = useMemo<PermissionCheck[]>(() => {
    const kinds = [...new Set(restartTargets.map(w => w.kind))]
    return kinds.map(k => {
      const d = RESOURCE_MAP[k]
      return { verb: 'patch', group: d.group, version: d.version, resource: d.resource, namespace: ns }
    })
  }, [restartTargets, ns])
  const { can: canPatchKind } = usePermissions(cluster, restartChecks)

  // 串行滚动重启引用方（批量重启同姿势），进度在原 toast 上按 id 原地刷新
  // F42-P3:在途旗——toast 动作钮无防重入,连点=同批 workload 叠发重启注解
  // (每次 PATCH 都推 restartedAt,滚动重启被连环打断);WorkloadActions 用 state busy
  // 挡钮,此处动作钮在 toast 内拿不到 state 投影,用 ref 同效
  const restartBusyRef = useRef(false)
  const restartReferrers = async () => {
    const targets = restartTargets
    if (targets.length === 0 || restartBusyRef.current) return
    restartBusyRef.current = true
    try {
    const id = `kv-restart-${ns}-${name}`
    let done = 0
    let skipped = 0
    let failed = 0
    toast.loading(tf('kv:restartProgress', { done: 0, total: targets.length }), { id })
    for (const w of targets) {
      const d = RESOURCE_MAP[w.kind]
      const chk = restartChecks.find(c => c.group === d.group && c.resource === d.resource)
      if (!chk || !canPatchKind(chk)) {
        skipped++
      } else {
        try {
          await restartWorkloadRollout(cluster, itemPath(d, w.ns, w.name), `${kind} 变更后滚动重启引用方`)
          done++
        } catch {
          failed++
        }
      }
      toast.loading(tf('kv:restartProgress', { done: done + skipped + failed, total: targets.length }), { id })
    }
    const rest = [
      skipped > 0 ? tf('kv:restartSkippedN', { n: skipped }) : null,
      failed > 0 ? tf('kv:restartFailedN', { n: failed }) : null,
    ]
      .filter(Boolean)
      .join(' · ')
    if (failed > 0) toast.error(tf('kv:restartPartial', { done, total: targets.length, rest }), { id })
    else if (skipped > 0) toast.info(tf('kv:restartPartial', { done, total: targets.length, rest }), { id })
    else toast.success(tf('kv:restartDone', { n: done }), { id })
    } finally {
      restartBusyRef.current = false
    }
  }

  const save = async () => {
    if (!kind) return
    setBusy(true)
    try {
      // 表单只管 data/binaryData/stringData：先 GET 最新对象，type/labels/annotations/其他键
      // 连同最新 resourceVersion 从服务端现值带过去，PUT 不静默丢字段、不吃陈旧 RV
      const cur = await get<K8sObject>(cluster, path)
      const base = { ...(cur as unknown as Record<string, unknown>) }
      delete base.status // 只读汇总字段，不必回传
      // RV 用打开时的定格值：服务端已变（他人保存）→ 409 → 下面的 isConflict 分支
      // 如实提示；GET 仍负责非表单字段（type/labels/未编辑键）的合并
      base.metadata = { ...(base.metadata as object ?? {}), resourceVersion: baseRvRef.current }
      await putObject(cluster, path, buildBody(base, kind, rows, roData) as unknown as K8sObject, `${kind} 键值编辑保存`)
      // 有可重启引用方才挂动作（诚实原则：没有可作用对象就不演快捷）；权限细节点击时才点名
      toast.success(
        tf('kv:saved', { name }),
        restartTargets.length > 0
          ? { action: { label: t('kv:restartAction'), onClick: () => void restartReferrers() } }
          : undefined,
      )
      queryClient.invalidateQueries({ queryKey: ['yaml', cluster, path] })
      setConfirm(false)
      setOpen(false)
    } catch (e) {
      const detail = e instanceof ApiError && e.isConflict ? t('kv:conflict') : e instanceof Error ? e.message : String(e)
      toast.error(tf('kv:saveFailed', { error: detail }))
    } finally {
      setBusy(false)
    }
  }

  if (!kind) return null

  // 保存影响面（P1#3）：env/envFrom 的值注入后不随保存更新（要重启 Pod），卷挂载由
  // kubelet 同步。数据未到/失败时不提——没有确证数字就一个引用都不说。
  const impactReady = consumers != null && !consumers.loading && consumers.error === null
  const nEnv = impactReady ? consumers!.workloads.filter(w => w.methods.includes('env') || w.methods.includes('envFrom')).length : 0
  const nVol = impactReady ? consumers!.workloads.filter(w => w.methods.includes('volume')).length : 0

  const Icon = kind === 'Secret' ? Lock : FileText
  const saveClick = () => {
    if (errors.length) {
      toast.error(errors[0]!)
      return
    }
    // Secret 明文上传 + 集群内可见（base64 非加密）值得一次显式确认；ConfigMap 本无秘密性，
    // 但被工作负载引用时保存前给一次后果确认（env 需重启 / 卷 kubelet 同步）
    if (kind === 'Secret' || nEnv + nVol > 0) setConfirm(true)
    else void save()
  }

  // 权限门控交给 GatedButton；immutable 时按钮已 disabled 不再渲染，禁用原因自挂 tooltip
  //（disabled 按钮不吃 hover 事件，同 GatedButton 的内部处理）
  const trigger = immutable ? (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Button variant="outline" disabled>
              <Icon />
              {t('kv:edit')}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>{tf('kv:immutableTitle', { kind })}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  ) : (
    <GatedButton allowed={allowed} reason={reason} onClick={openEditor}>
      <Icon />
      {t('kv:edit')}
    </GatedButton>
  )

  return (
    <>
      {trigger}

      <Dialog open={open} onOpenChange={v => !busy && setOpen(v)}>
        <DialogContent className="max-w-3xl sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="text-sm">{tf('kv:titleEdit', { kind, name })}</DialogTitle>
            <DialogDescription className="text-[13px]">{t('kv:desc')}</DialogDescription>
          </DialogHeader>

          <div className="grid max-h-[70vh] min-h-0 gap-3 overflow-y-auto text-[13px]">
            <div className="space-y-2">
              {rows.length === 0 && <p className="text-[13px] text-muted-foreground">{t('kv:noRows')}</p>}
              {rows.map(r => (
                <div key={r.id} className="grid grid-cols-[minmax(120px,220px)_1fr_auto] items-start gap-2">
                  <Input
                    className="font-mono text-[13px]"
                    value={r.key}
                    placeholder={t('kv:keyPlaceholder')}
                    onChange={e => setRows(xs => xs.map(x => (x.id === r.id ? { ...x, key: e.target.value } : x)))}
                  />
                  <Textarea
                    // 行数随行内实际行数伸缩：单键配置文件一行，整份 nginx.conf 直接给到 16 行
                    rows={Math.min(MAX_ROWS, Math.max(MIN_ROWS, r.value.split('\n').length))}
                    className="min-h-8 font-mono text-[13px]"
                    value={r.value}
                    placeholder={t('kv:valuePlaceholder')}
                    onChange={e => setRows(xs => xs.map(x => (x.id === r.id ? { ...x, value: e.target.value } : x)))}
                  />
                  <Button
                    size="icon"
                    variant="ghost"
                    title={t('kv:removeRow')}
                    className="text-muted-foreground hover:text-destructive"
                    onClick={() => setRows(xs => xs.filter(x => x.id !== r.id))}
                  >
                    <X />
                  </Button>
                </div>
              ))}
              <Button variant="outline" onClick={() => setRows(xs => [...xs, newRow()])}>
                <Plus />
                {t('kv:addRow')}
              </Button>
            </div>

            {(roData.length > 0 || roBinary.length > 0) && (
              <section className="space-y-2">
                <span className="block text-[13px] font-medium">{t('kv:binarySection')}</span>
                {[...roData, ...roBinary].map(r => (
                  <div key={r.key} className="grid grid-cols-[minmax(120px,220px)_1fr] items-center gap-2 rounded-md border bg-muted/40 px-2 py-1.5">
                    <span className="truncate font-mono text-[13px]">{r.key}</span>
                    <span className="text-[13px] text-muted-foreground tabular-nums">
                      {r.bytes != null ? tf('kv:binaryBytes', { n: r.bytes }) : '—'} · {t('kv:binaryReadonly')}
                    </span>
                  </div>
                ))}
              </section>
            )}

            {errors.length > 0 && (
              <ul className="space-y-0.5 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-[13px] text-destructive">
                {errors.map(e => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            )}

            {/* 折叠在底部的只读预览：结构改动（type、annotations…）引导去 YAML 页，避免表单假装支持 */}
            <Collapsible>
              <CollapsibleTrigger className="flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground hover:text-foreground">
                <ChevronDown className="size-3.5" />
                {t('kv:yamlView')}
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2 space-y-1">
                <p className="text-[13px] text-muted-foreground">{t('kv:yamlHint')}</p>
                <pre className="max-h-[36vh] overflow-auto rounded-md bg-muted p-2 font-mono text-[13px]">
                  {yamlText}
                </pre>
              </CollapsibleContent>
            </Collapsible>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              {t('res:cancel')}
            </Button>
            <Button disabled={!allowed || busy} onClick={saveClick}>
              {busy && <Loader2 className="animate-spin" />}
              {t('kv:save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 保存确认：Secret = base64 非加密警告（强制）；ConfigMap = 仅被引用时出现。
          下方追加消费者后果行（env 不自动更新需重启 / 卷由 kubelet 同步） */}
      <AlertDialog open={confirm} onOpenChange={v => !busy && setConfirm(v)}>
        <AlertDialogContent className="sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">
              {kind === 'Secret' ? t('kv:secretWarnTitle') : t('kv:cmImpactTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[13px] leading-5">
              {kind === 'Secret' && t('kv:secretWarnDesc')}
              {nEnv > 0 && (
                <span className="mt-2 block text-caution">{tf('kv:impactEnv', { n: nEnv })}</span>
              )}
              {nVol > 0 && (
                <span className="mt-2 block">{t('kv:impactVolume')}</span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t('res:cancel')}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => void save()}>
              {t('kv:secretWarnConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

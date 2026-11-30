import type { Pod } from '@/api/types'
import { severityTone, toneDot } from './tone'

/** 人类可读时长：3d2h / 5m / 12s */
export function age(ts?: string): string {
  if (!ts) return '-'
  const ms = Date.now() - new Date(ts).getTime()
  if (Number.isNaN(ms) || ms < 0) return '-'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`
  const d = Math.floor(h / 24)
  return `${d}d${h % 24 ? ` ${h % 24}h` : ''}`
}

export function fmtTime(ts?: string): string {
  if (!ts) return '-'
  const d = new Date(ts)
  return d.toLocaleString('zh-CN', { hour12: false })
}

/** 紧凑时间：MM-DD HH:mm（审计页传 sec=true——同分钟先后双写是最常对的账） */
export function shortTime(ts?: string, sec = false): string {
  if (!ts) return '-'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  // 跨年补年份：REPORT_CAP=20 份历史可跨年以上，纯 MM-DD 会歧义（当年保持紧凑）
  const date = [
    ...(d.getFullYear() !== new Date().getFullYear() ? [p(d.getFullYear() % 100)] : []),
    p(d.getMonth() + 1),
    p(d.getDate()),
  ].join('-')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${date} ${sec ? `${hm}:${p(d.getSeconds())}` : hm}`
}

/** podWaitingReason 消费的容器状态子集：Pod 的 ContainerStatus 与总览 WorkloadRowPods 的宽松行形状都兼容 */
interface CrashEvidence {
  restartCount?: number
  state?: { waiting?: { reason?: string } | null; running?: unknown; terminated?: { reason?: string; exitCode?: number } | null } | null
  lastState?: { terminated?: { reason?: string; exitCode?: number } | null } | null
}

/**
 * 容器崩溃证据 SSOT（Pods 列表状态列 / Pod 详情头 / 总览 WorkloadRowPods 三处共用，
 * 同一 Pod 不得在两屏给出不同说法）：waiting.reason（CrashLoopBackOff/ImagePullBackOff）
 * 优先；刚重启的瞬时 waiting 尚未写入时退用 state.terminated（本次死因）或
 * lastState.terminated（restartCount>0 才看上次）——phase=Running 也可能正在崩。
 * Completed（正常退出）不算崩。
 */
export function podWaitingReason(cs: readonly CrashEvidence[]): string | null {
  for (const c of cs) {
    if (c.state?.waiting?.reason) return c.state.waiting.reason
  }
  for (const c of cs) {
    // 刚崩（state.terminated）：直接给本次原因；重启窗口里（running）：给上次死因
    const t = c.state?.terminated?.reason ?? ((c.restartCount ?? 0) > 0 ? c.lastState?.terminated?.reason : null)
    if (t && t !== 'Completed') return t
  }
  return null
}

interface PodHealth {
  key: 'running' | 'waiting' | 'crashed' | 'terminated' | 'pending'
  label: string
  dot: string // tailwind 背景色
}

export function podHealth(pod: Pod): PodHealth {
  const cs = pod.status.containerStatuses ?? []
  const allReady = cs.length > 0 && cs.every(c => c.ready)
  // 状态点一律用主题语义 token（与 PodDetailPage 容器行同色，禁止原始 Tailwind 调色板）
  if (pod.status.phase === 'Failed') return { key: 'terminated', label: 'Failed', dot: 'bg-negative' }
  if (pod.status.phase === 'Succeeded') return { key: 'terminated', label: 'Succeeded', dot: 'bg-muted-foreground' }
  if (pod.status.phase === 'Pending') return { key: 'pending', label: 'Pending', dot: 'bg-caution' }
  // 崩溃/等待原因走 podWaitingReason 单一来源：此前退避窗口落 anyTerminated→笼统
  // 「Terminated」，phase=Running 旁自相矛盾且与总览 chip 互相变卦（报告 2.1-P1）
  const reason = podWaitingReason(cs)
  if (reason) {
    const tone = severityTone(reason)
    // 未入 severityTone 表的 reason（BackOff 类兜底等）本身就是异常事实，默认 negative
    const t = tone === 'muted' ? ('negative' as const) : tone
    return { key: t === 'caution' ? 'waiting' : 'crashed', label: reason, dot: toneDot[t] }
  }
  if (allReady) return { key: 'running', label: 'Running', dot: 'bg-positive' }
  return { key: 'pending', label: 'Running (not ready)', dot: 'bg-caution' }
}

/** 资源量：500m → "500m", 2 → "2", 1Gi → "1Gi"（原样展示已足够，仅补 CPU 单位） */
export function cpuDisplay(v: string): string {
  if (v.endsWith('m')) return v
  // F23-P3:非 m 后缀一律拼 'c' 会把合法量上屏成假单位(1000000n→「1000000nc」,
  // 1e-1→「1e-1c」);解析成功走核数格式化,解析失败原样透传不造单位
  const n = parseQty(v)
  return n === null ? v : fmtCpu(n)
}

// ---------- K8s quantity 解析与人读格式化（metrics 用量列共享） ----------

const QTY_MULT: Record<string, number> = {
  '': 1, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
}

/** 资源表 quantity 列排序值(F41-F1/F2,ResourceDataTable 共用):
 *  数字直取;串走 parseQty;扩容在途双值串「10Gi → 20Gi」(registry pvcCapText
 *  自述常态)按首个可解析段取,整串判不可解析会让该表整列恒序。解析不出返回 null。 */
export function quantityValue(v: unknown): number | null {
  if (typeof v === 'number') return v
  if (typeof v !== 'string') return null
  const direct = parseQty(v)
  if (direct != null) return direct
  for (const tk of v.split(/\s+/)) {
    const q = parseQty(tk)
    if (q != null) return q
  }
  return null
}

/** quantity 升序比较器:缺值/坏串垫底(升序),不冒充可比数字。
 *  旧实现 `?? -Infinity` 让缺值首击(asc)置顶,与「沉底」注释相反。 */
export function compareQuantity(a: unknown, b: unknown): number {
  const x = quantityValue(a)
  const y = quantityValue(b)
  if (x == null && y == null) return 0
  if (x == null) return 1
  if (y == null) return -1
  return x - y
}

/** k8s quantity → 数值（cpu 毫核归一为核，内存归一为字节）；无法解析 → null */
export function parseQty(v: string | undefined): number | null {
  if (!v) return null
  // F23-P3:补 k8s 合法记法——科学计数(1e6)与 Ei(旧表缺,1Ei 内存配额曾回退「-」)
  const m = /^([0-9]+(?:\.[0-9]+)?)(?:e([+-]?[0-9]+))?([A-Za-z]*)$/i.exec(v.trim())
  if (!m) return null
  // 裸下标让 '1constructor' 命中原型链对象→NaN 闯过下游「===null」闸门;hasOwn 只认字面键
  const base = Object.hasOwn(QTY_MULT, m[3]) ? QTY_MULT[m[3]] : undefined
  if (base === undefined) return null
  const exp = m[2] !== undefined && m[2] !== '' ? Number(m[2]) : 0
  return Number(m[1]) * 10 ** exp * base
}

/** 核数 → "125m" / "1.2c"（<1 核用毫核，与 kubectl top 观感一致） */
export function fmtCpu(cores: number | null): string {
  if (cores == null) return '-'
  if (cores < 1) return `${Math.round(cores * 1000)}m`
  return `${(Math.round(cores * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}c`
}

/** 字节 → "123Mi" / "1.5Gi"（二进位，k8s 惯用单位） */
export function fmtBytes(bytes: number | null): string {
  if (bytes == null) return '-'
  const units = ['B', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${(Math.round(v * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })}${units[i]}`
}

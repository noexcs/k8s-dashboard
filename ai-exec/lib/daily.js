// @ts-check
/**
 * 日摘要（独立于 20 份明细配额）：报告 20×30min≈10 小时就把状态史毁掉，
 * 「回看一周」在任何界面都拼不出来。每天一行 JSONL（异常计数+added/resolved 键并集），
 * 周视图读 7 行即可。只增不改，14 天封顶。
 */
import { existsSync, readFileSync } from 'node:fs'
import { writeAtomic } from './atomic.js'
import { join } from 'node:path'
import { config } from './config.js'

const FILE = join(config.dataDir, 'inspect_daily.jsonl')
const KEEP_DAYS = 14

/**
 * @param {{ cluster?: string; generatedAt?: string; water?: { pctCpu: number | null, pctMem: number | null } | null; findings?: { id?: string; entries?: { key?: string; ns?: string; name?: string; cause?: string; reason?: string }[] }[] }} report
 * @param {{ added?: string[]; resolved?: string[] }} diff
 */
export function recordDaily(report, diff) {
  if (!report.cluster || !report.generatedAt) return
  // 日键按本地时区（F4-P3）：toISOString 的 UTC 日切会把 UTC+8 凌晨 0-8 点的扫描
  // 记进昨天——全站时间展示为本地时区（77a25bc 先例），口径必须一致
  const d0 = new Date(report.generatedAt)
  const day = Number.isNaN(d0.getTime()) ? '' : d0.toLocaleDateString('en-CA')
  if (!day) return
  try {
    const lines = existsSync(FILE) ? readFileSync(FILE, 'utf8').split('\n').filter(Boolean) : []
    /** @type {Map<string, { date: string; cluster: string; ts: string; findings: number; added: string[]; resolved: string[]; worst?: string[]; worstTotal?: number; water?: { pctCpu: number | null, pctMem: number | null } }>} */
    const byDay = new Map()
    for (const ln of lines) {
      try {
        const o = JSON.parse(ln)
        byDay.set(`${o.date}/${o.cluster}`, o)
      } catch { /* 半行跳过 */ }
    }
    const k = `${day}/${report.cluster}`
    const prev = byDay.get(k)
    const findings = (report.findings ?? []).reduce((a, f) => a + (f.entries?.length ?? 0), 0)
    // 复盘最小富快照：明细 20 份≈10 小时轮换完，一周后「那天到底是哪几条」只剩当日最重一轮的摘要
    const worstFull = (report.findings ?? []).flatMap(f => (f.entries ?? []).map(e => `${e.key ?? `${f.id}/${e.ns ?? ''}/${e.name ?? ''}`}${e.cause || e.reason ? ` · ${e.cause || e.reason}` : ''}`))
    const worst = worstFull.slice(0, 20)
    // 保 worst 用「快照条数」比较（F4-P2）：prev.findings 每轮被最新扫描覆写，
    // 同日第三次零异常扫描 0>=0 成立会把当日最重一轮的快照清空（模块头承诺失守）。
    // F31-P3:比较必须用截断前总数——双轮都超 20 时截断后恒 20>=20，轻轮（25 项）
    // 会覆写重轮（87 项）的快照；worstTotal 随快照落盘供后续轮次比较
    const prevWorst = (report.findings ?? []).length > 0 && worstFull.length >= (prev?.worstTotal ?? prev?.worst?.length ?? 0) ? worst : (prev?.worst ?? worst)
    byDay.set(k, {
      date: day,
      cluster: report.cluster,
      ts: report.generatedAt,
      worst: prevWorst,
      worstTotal: prevWorst === worst ? worstFull.length : (prev?.worstTotal ?? prev?.worst?.length ?? 0),
      // F7-P3:本轮无水位（clusterCapacity 内部吞错返回 null,瞬时 403/超时即触发）
      // 不能把当日早前拿到的水位抹掉——周回看 tooltip 曾因此永久缺格（同 worst 保大数纪律）
      ...(report.water ? { water: report.water } : prev?.water ? { water: prev.water } : {}),
      // 计数取当日最新一次扫描；added/resolved 取当日累计并集
      findings,
      added: [...new Set([...(prev?.added ?? []), ...(diff?.added ?? [])])].slice(0, 500),
      resolved: [...new Set([...(prev?.resolved ?? []), ...(diff?.resolved ?? [])])].slice(0, 500),
    })
    const kept = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-KEEP_DAYS * 8)
    writeAtomic(FILE, kept.map(o => JSON.stringify(o)).join('\n') + '\n')
  } catch { /* 只读挂载不拦扫描 */ }
}

/** @param {string} cluster @returns {{ date: string; cluster: string; ts: string; findings: number; added: string[]; resolved: string[] }[]} 近 days 天 */
export function listDaily(cluster, days = 7) {
  if (!existsSync(FILE)) return []
  try {
    return readFileSync(FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter((o) => o && (!cluster || o.cluster === cluster))
      .slice(-days)
  } catch {
    return []
  }
}

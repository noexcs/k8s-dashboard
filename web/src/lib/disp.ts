/**
 * 处置（认领）是否作废 = 「复发」的唯一判定：处置时间早于对象最近一次 status 转态。
 * 首页与巡检页共用本函数——同一个键在两页必须给出同一个结论。
 * 无转态证据（lastTransition 空）= 保守维持认领（长时 Job 常无 conditions）。
 */
export function dispStale(dispTs?: string, lastTransition?: string): boolean {
  if (!dispTs || !lastTransition) return false
  // F23-P3:两串精度不同(dispTs=浏览器毫秒 ISO,转态= k8s 秒精度)——字典序
  // 让同秒认领 '…30.456Z' < '…30Z' 恒真,永久谎报复发;按时间戳比,解析失败保守维持
  const a = Date.parse(dispTs)
  const b = Date.parse(lastTransition)
  if (Number.isNaN(a) || Number.isNaN(b)) return false
  return a < b
}

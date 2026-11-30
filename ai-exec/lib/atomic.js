// @ts-check
/**
 * 整文件原子重写（F41-3）：tmp+rename，同 sessions.js F40-P2 / overrides.js F31-P3 口径。
 * 裸 writeFileSync('w') 先截断再写——进程崩或 ENOSPC 落在截断与写完之间的窗口时，
 * 多集群共享的整份历史（reports.jsonl/daily/handover…）一并毁掉；重启后 diff 无基线
 * 还会把存量异常全计新增触发 webhook 假叫修。
 * 失败路径 finally 清 tmp 残档（F41-1：带 pid 的 tmp 名不主动清就永久占位，排障噪音）。
 */
import { renameSync, rmSync, writeFileSync } from 'node:fs'

/** @param {string} file @param {string | Buffer} content */
export function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, content)
    renameSync(tmp, file)
  } finally {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* rename 成功时 tmp 已不存在（force 本就忽略 ENOENT）；目录占位等异常残态不反噬主写错误 */
    }
  }
}

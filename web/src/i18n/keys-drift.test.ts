// @ts-check
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { STRINGS } from './strings'

/**
 * i18n 键漂移闸（derive-and-gate）：源码里 t('ns:key')/tf('ns:key') 与字典
 * strings.*.ts 是同一事实的两份手抄——漏定义=UI 直接吐原始键给用户。
 * 只匹配完整字面量键（'ns:key' / `ns:key` 直收）；模板插值键静态不可判,
 * 不在闸内(口径如实声明于下方下界断言旁)。
 * 已登记决策(accepted-deviation,owner=web/infra,触发器):全仓插值键写法
 * `` t(`ns:x${y}`) `` 现为 0(grep 验证),不预造 CI 谓;一旦出现插值键,
 * 本文件须补「静态前缀 ⊆ 定义前缀族」断言后才可合入。
 */
function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.(ts|tsx)$/.test(p)) out.push(p)
  }
  return out
}

describe('i18n 键:源码引用 ⊆ 字典定义', () => {
  const used = new Set<string>()
  for (const f of walk(process.cwd() === 'web' ? 'src' : join(process.cwd(), 'src'))) {
    // 剥注释再扫:JSDoc 示例 t('pods:restarted', …) 曾在 index.ts 造成假红(实测)
    const src = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    for (const m of src.matchAll(/\b(?:t|tf)\(\s*['`]([a-z][a-z0-9]*:[A-Za-z0-9]+)['`]/g)) used.add(m[1] ?? '')
  }
  // 下界:抽取本身失效(路径错/正则退化)会让闸静默全绿——不许
  expect(used.size).toBeGreaterThan(800)
  const missing = [...used].filter(k => !Object.hasOwn(STRINGS, k)).sort()
  it(`无引用未定义键(缺=UI 吐原始键;当前引用 ${used.size} 个)`, () => {
    expect(missing).toEqual([])
  })
})

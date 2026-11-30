// F37-P0 回归：AIServiceCard 渲染期引用顺序闸。
// 曾把 cfgFail 声明(:923)留在 field()/keyField() 首次调用(providersBlock 构造,:912-914)
// 之后 → 冷开设置页首帧必崩 ReferenceError(cfgQ.data 未回时 loading 项读 TDZ 变量),
// 整页进 ErrorBoundary。tsc/vitest/curl 全绿,组件无 jsdom 环境——退为静态断言:
// 两个渲染期工厂的调用行必须晚于 cfgFail 声明行(等价重放渲染期执行序)。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const src = readFileSync(new URL('./AIServiceCard.tsx', import.meta.url), 'utf8')
const lineOf = (re: RegExp) => src.slice(0, src.search(re)).split('\n').length

describe('AIServiceCard 渲染期引用顺序', () => {
  it('cfgFail 声明先于一切文本引用(F37-P0 防回归)', () => {
    const decl = lineOf(/const cfgFail = cfgQ\.isError/)
    expect(decl).toBeGreaterThan(0)
    // 曾崩形态:field/keyField 工厂体内 `!cfgQ.data && !cfgFail` 在 providersBlock
    // 构造期(渲染期)被执行——工厂「定义」合法(惰性闭包),文本首引用必须晚于声明
    const firstRef = lineOf(/!cfgQ\.data && !cfgFail/)
    expect(firstRef, '曾把 cfgFail 留在工厂首次调用之后:冷开必崩 ReferenceError').toBeGreaterThan(decl)
    const blockStart = lineOf(/const providersBlock = \(/)
    expect(firstRef).toBeLessThan(blockStart) // 证明确实是构造期执行(若在 JSX 消费点则无此险)
  })
})

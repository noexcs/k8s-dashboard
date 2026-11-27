import { describe, expect, it } from 'vitest'
import { severityTone } from './tone'

// #15 子串陷阱：'NotReady' 含 'ready' 子串，POSITIVE 表先命中就会把节点宕机（红情）
// 涂绿——节点列表/详情两页同色修复的前提是这个判定顺序，故钉死在此：
// NEGATIVE 先查 + 'notready' 显式入表，未来任何人重排/删键都会先红在这里。
describe('severityTone', () => {
  it('NotReady = negative（不被 ready 子串误判 positive）', () => {
    expect(severityTone('NotReady')).toBe('negative')
    expect(severityTone('notready')).toBe('negative')
  })
  it('Ready 本身仍是 positive', () => {
    expect(severityTone('Ready')).toBe('positive')
  })
  it('既有键不受影响（判定顺序回归）', () => {
    expect(severityTone('CrashLoopBackOff')).toBe('negative')
    expect(severityTone('OOMKilled')).toBe('negative')
    expect(severityTone('Pending')).toBe('caution')
    expect(severityTone('ImagePullBackOff')).toBe('caution')
    expect(severityTone('Running')).toBe('positive')
    expect(severityTone(undefined)).toBe('muted')
  })
})

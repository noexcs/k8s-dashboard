import { describe, expect, it } from 'vitest'
import type { Pod } from '@/api/types'
import { compareQuantity, podHealth, podWaitingReason, quantityValue } from './format'

// 崩溃证据单一来源契约：podWaitingReason 是 Pods 列表状态列 / Pod 详情头 / 总览
// WorkloadRowPods 三处共用的 SSOT，podHealth 只许消费它——同一 Pod 三屏不得两种说法。

type Cs = NonNullable<Pod['status']['containerStatuses']>

function pod(phase: string, containerStatuses: Cs = []): Pod {
  return { status: { phase, containerStatuses } } as unknown as Pod
}

const running = (restartCount = 0): Cs =>
  [{ name: 'c', image: 'i', ready: true, restartCount, state: { running: { startedAt: '2026-01-01T00:00:00Z' } } }]

describe('podWaitingReason', () => {
  it('waiting.reason 优先（CrashLoopBackOff/backoff 类都直接给原因）', () => {
    expect(podWaitingReason([{ state: { waiting: { reason: 'CrashLoopBackOff' } } }])).toBe('CrashLoopBackOff')
    expect(podWaitingReason([{ state: { waiting: { reason: 'ImagePullBackOff' } } }])).toBe('ImagePullBackOff')
  })
  it('waiting 尚未写入时退用本次 terminated 原因（phase=Running 也可能正在崩）', () => {
    expect(podWaitingReason([{ state: { terminated: { reason: 'Error', exitCode: 1 } } }])).toBe('Error')
  })
  it('running 窗口给上次死因（restartCount>0 才看 lastState）', () => {
    expect(
      podWaitingReason([{ restartCount: 37, state: { running: {} }, lastState: { terminated: { reason: 'OOMKilled' } } }]),
    ).toBe('OOMKilled')
    // 从未重启过的 running 没有崩溃证据
    expect(podWaitingReason([{ restartCount: 0, state: { running: {} }, lastState: { terminated: { reason: 'OOMKilled' } } }])).toBeNull()
  })
  it('Completed（正常退出）不算崩；干净 running 无证据', () => {
    expect(podWaitingReason([{ restartCount: 1, state: { terminated: { reason: 'Completed' } } }])).toBeNull()
    expect(podWaitingReason(running())).toBeNull()
    expect(podWaitingReason([])).toBeNull()
  })
})

describe('podHealth', () => {
  it('退避窗口：CrashLoopBackOff 红（与此前一致）', () => {
    const h = podHealth(pod('Running', [{ name: 'c', image: 'i', ready: false, restartCount: 37, state: { waiting: { reason: 'CrashLoopBackOff' } } }]))
    expect(h).toEqual({ key: 'crashed', label: 'CrashLoopBackOff', dot: 'bg-negative' })
  })
  it('刚崩窗口：给出具体死因而非笼统 Terminated（2.1-P1 闪变根修）', () => {
    const h = podHealth(pod('Running', [{ name: 'c', image: 'i', ready: false, restartCount: 37, state: { terminated: { reason: 'Error', exitCode: 1 } } }]))
    expect(h.label).toBe('Error')
    expect(h.key).toBe('crashed')
    expect(h.dot).toBe('bg-negative')
  })
  it('三处同源：podHealth 的状态文本恒等于 podWaitingReason 的取值', () => {
    const cs = [{ name: 'c', image: 'i', ready: true, restartCount: 5, state: { running: { startedAt: '' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }]
    expect(podHealth(pod('Running', cs)).label).toBe(podWaitingReason(cs))
  })
  it('backoff 等待类（ImagePullBackOff）维持 caution 黄', () => {
    const h = podHealth(pod('Running', [{ name: 'c', image: 'i', ready: false, restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff' } } }]))
    expect(h).toEqual({ key: 'waiting', label: 'ImagePullBackOff', dot: 'bg-caution' })
  })
  it('phase 终态/Pending 判定不变', () => {
    expect(podHealth(pod('Failed')).label).toBe('Failed')
    expect(podHealth(pod('Succeeded', running())).label).toBe('Succeeded')
    expect(podHealth(pod('Pending')).label).toBe('Pending')
  })
  it('干净 running 不受影响', () => {
    expect(podHealth(pod('Running', running()))).toEqual({ key: 'running', label: 'Running', dot: 'bg-positive' })
  })
})

// F41 回归闸:资源表 quantity 排序(F40-F1 的数值化 + F41-F1 的缺值垫底/双值串)。
// 旧实现 `?? -Infinity` 缺值首击(asc)置顶与注释相反;「10Gi → 20Gi」整串判不可解析
// 让 PVC 扩容页该列恒序(原始 string.localeCompare 断言即红)。
describe('compareQuantity / quantityValue(F41)', () => {
  it('核数按数值排:8 < 10 < 64(字典序会 10 < 64 < 8)', () => {
    expect(['64', '8', '10'].sort(compareQuantity)).toEqual(['8', '10', '64'])
  })
  it('缺值/坏串升序垫底,不冒充最小值', () => {
    expect(['-', undefined, '8'].sort(compareQuantity)).toEqual(['8', '-', undefined])
    expect(compareQuantity(null, undefined)).toBe(0)
  })
  it('PVC 扩容双值串按首个可解析段排', () => {
    expect(quantityValue('10Gi → 20Gi')).toBe(10 * 1024 ** 3)
    expect(['10Gi → 20Gi', '1Gi → 2Gi', '512Mi'].sort(compareQuantity)).toEqual([
      '512Mi',
      '1Gi → 2Gi',
      '10Gi → 20Gi',
    ])
  })
  it('内存 Mi/Gi 归一字节:512Mi < 1Gi', () => {
    expect(['1Gi', '512Mi'].sort(compareQuantity)).toEqual(['512Mi', '1Gi'])
  })
})

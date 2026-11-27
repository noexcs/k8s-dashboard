// 克隆消毒（Job 段）回归：预填 YAML 残留 controller-uid/job-name 时 Apply 必与源 Job
// selector 冲突（PM 报告 §2.7 P0），此测试锁死「剥干净 + 用户意图字段保留」两侧。
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { stripForClone } from './CreateResourceDialog'

const UID = '61ef0000-1111-2222-3333-444455556666'

function failedJob() {
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: 'demo-fail',
      namespace: 'demo',
      uid: UID,
      resourceVersion: '123',
      creationTimestamp: '2026-11-28T01:00:00Z',
      labels: {
        'batch.kubernetes.io/controller-uid': UID,
        'batch.kubernetes.io/job-name': 'demo-fail',
        'controller-uid': UID,
        'job-name': 'demo-fail',
        team: 'ops',
      },
    },
    spec: {
      completions: 2,
      parallelism: 2,
      backoffLimit: 3,
      selector: {
        matchLabels: { 'batch.kubernetes.io/controller-uid': UID, 'controller-uid': UID },
      },
      template: {
        metadata: {
          labels: { 'batch.kubernetes.io/controller-uid': UID, 'job-name': 'demo-fail', app: 'batch-task' },
        },
        spec: {
          restartPolicy: 'Never',
          containers: [{ name: 'task', image: 'busybox', command: ['sh', '-c', 'exit 1'] }],
        },
      },
    },
    status: { failed: 1, startTime: '2026-11-28T01:00:01Z', completionTime: '2026-11-28T01:00:23Z' },
  }
}

describe('stripForClone：Job 消毒', () => {
  it('输出 YAML 不再含任何 controller-uid / job-name 痕迹', () => {
    const out = stripForClone(failedJob())
    expect(out).not.toMatch(/controller-uid/i)
    expect(out).not.toMatch(/job-name/i)
    expect(out).not.toContain(UID)
  })

  it('用户意图字段与自有标签保留；系统 selector 整段剥除', () => {
    const out = parse(stripForClone(failedJob())) as Record<string, any>
    expect(out.metadata.name).toBe('demo-fail-copy')
    expect(out.spec.completions).toBe(2)
    expect(out.spec.parallelism).toBe(2)
    expect(out.spec.backoffLimit).toBe(3)
    expect(out.spec.template.spec.containers[0].image).toBe('busybox')
    // 剥剩空 matchLabels = 「匹配所有 Pod」危险语义 → selector 必须整段消失
    expect(out.spec.selector).toBeUndefined()
    // 自有键保留、系统键剥除
    expect(out.metadata.labels).toEqual({ team: 'ops' })
    expect(out.spec.template.metadata.labels).toEqual({ app: 'batch-task' })
    expect(out.status).toBeUndefined()
    expect(out.metadata.uid).toBeUndefined()
  })

  it('不改调用方持有的源对象（详情页 parsed 与克隆共用）', () => {
    const src = failedJob()
    stripForClone(src)
    expect(src.spec.selector.matchLabels).toHaveProperty('controller-uid', UID)
    expect(src.metadata.labels).toHaveProperty('job-name', 'demo-fail')
    expect(src.spec.template.metadata.labels).toHaveProperty('job-name', 'demo-fail')
  })

  it('其他 kind 行为不变：自有 selector 与标签原样保留', () => {
    const deploy = {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'demo-web', namespace: 'demo', labels: { 'job-name': 'look-like-job' } },
      spec: {
        replicas: 2,
        selector: { matchLabels: { app: 'demo-web' } },
        template: { metadata: { labels: { app: 'demo-web' } }, spec: { containers: [{ name: 'c', image: 'nginx' }] } },
      },
      status: { readyReplicas: 2 },
    }
    const out = parse(stripForClone(deploy)) as Record<string, any>
    expect(out.spec.selector).toEqual({ matchLabels: { app: 'demo-web' } })
    // 非 Job kind 不触发 Job 剥离表：labels 只走通用的 revision/pod-template-hash 规则
    expect(out.metadata.labels).toEqual({ 'job-name': 'look-like-job' })
    expect(out.spec.replicas).toBe(2)
  })
})

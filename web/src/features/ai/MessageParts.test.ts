// 批准卡降权判据契约测试（round-4 高#1）：前端 DRY_RUN_TOOLS 是后端
// ai-exec/lib/permissions.js 同名集合的镜像——后端对集合外工具忽略 dryRun 直接执行，
// 若这里对任意工具的 dryRun 都降权，「按预览批准 exec_pod」= 直接进容器执行。
// 此文件锁死「只有白名单工具 + dryRun===true 才走只读措辞」。
import { describe, expect, it } from 'vitest'
import { isReadOnlyIntent } from './MessageParts'

describe('isReadOnlyIntent：dryRun 降权只认后端有 dryRun 通道的工具', () => {
  it('集合外工具带 dryRun 一律维持写措辞（后端会忽略该参数直接执行）', () => {
    expect(isReadOnlyIntent('exec_pod', { ns: 'default', pod: 'p', command: ['rm', '-rf', '/data'], dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('helm_uninstall', { name: 'r', ns: 'default', dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('helm_upgrade', { name: 'r', ns: 'default', dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('k8s_get', { apiPath: '/api/v1/pods', dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('disposition_set', { dryRun: true })).toBe(false)
  })

  it('白名单工具 dryRun===true → 只读措辞（与后端 readOnlySubAction 同判据）', () => {
    for (const name of ['apply_yaml', 'delete_resource', 'scale', 'patch_resource', 'rollout', 'drain']) {
      expect(isReadOnlyIntent(name, { ns: 'default', name: 'x', dryRun: true })).toBe(true)
    }
  })

  it('k8s_request 额外要求写方法：GET/POST/缺 method 不降权', () => {
    expect(isReadOnlyIntent('k8s_request', { method: 'PATCH', apiPath: '/api/v1/configmaps/x', dryRun: true })).toBe(true)
    expect(isReadOnlyIntent('k8s_request', { method: 'PUT', apiPath: '/api/v1/configmaps/x', dryRun: true })).toBe(true)
    expect(isReadOnlyIntent('k8s_request', { method: 'DELETE', apiPath: '/api/v1/configmaps/x', dryRun: true })).toBe(true)
    // GET 由 smart 门处理（含 secrets 拦截）；POST 子资源 dryRun 副作用不保证
    expect(isReadOnlyIntent('k8s_request', { method: 'GET', apiPath: '/api/v1/pods', dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('k8s_request', { method: 'POST', apiPath: '/api/v1/namespaces/default/serviceaccounts/sa/token', dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('k8s_request', { apiPath: '/api/v1/configmaps/x', dryRun: true })).toBe(false)
  })

  it('dryRun 只认严格 true；缺参数/形状异常不降权', () => {
    expect(isReadOnlyIntent('scale', { ns: 'default', name: 'web', replicas: 0, dryRun: 'true' })).toBe(false)
    expect(isReadOnlyIntent('scale', { ns: 'default', name: 'web', replicas: 0, dryRun: 1 })).toBe(false)
    expect(isReadOnlyIntent('scale', { ns: 'default', name: 'web', replicas: 0 })).toBe(false)
    expect(isReadOnlyIntent('rollout', undefined)).toBe(false)
    expect(isReadOnlyIntent('rollout', 'not-an-object')).toBe(false)
  })

  it('READ_ONLY_ACTIONS 通道不受影响：rollout status/history 只读，实写动作不降权', () => {
    expect(isReadOnlyIntent('rollout', { action: 'status', ns: 'default', name: 'web' })).toBe(true)
    expect(isReadOnlyIntent('rollout', { action: 'history', ns: 'default', name: 'web' })).toBe(true)
    expect(isReadOnlyIntent('rollout', { action: 'restart', ns: 'default', name: 'web' })).toBe(false)
  })
})

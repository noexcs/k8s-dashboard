import { describe, expect, it } from 'vitest'
import { deniedReason } from './usePermissions'

// 禁用态点名文案 = SSAR 自检参数的直译（verb+资源级）。文案口径锁死：
// 只点名到 verb+资源，不出现「规则名」等面板拿不到的事实。
describe('deniedReason', () => {
  it('单 check：「无 <资源> 的 <verb> 权限」（默认 zh）', () => {
    expect(deniedReason({ verb: 'delete', group: '', version: 'v1', resource: 'pods', namespace: 'ns1' })).toBe('无 pods 的 delete 权限')
  })
  it('同资源多 verb 合成「update/patch」一条（scale 门的 update∥patch 形态）', () => {
    expect(
      deniedReason(
        { verb: 'update', group: 'apps', version: 'v1', resource: 'deployments/scale', namespace: 'ns1' },
        { verb: 'patch', group: 'apps', version: 'v1', resource: 'deployments/scale', namespace: 'ns1' },
      ),
    ).toBe('无 deployments/scale 的 update/patch 权限')
  })
  it('跨资源门（drain = update nodes + delete pods）用 · 并列', () => {
    expect(
      deniedReason(
        { verb: 'update', group: '', version: 'v1', resource: 'nodes' },
        { verb: 'delete', group: '', version: 'v1', resource: 'pods', namespace: 'ns1' },
      ),
    ).toBe('无 nodes 的 update 权限 · 无 pods 的 delete 权限')
  })
  it('条件缺失的 check（undefined）跳过，不造半句', () => {
    expect(deniedReason(undefined, { verb: 'get', group: '', version: 'v1', resource: 'pods/log' })).toBe('无 pods/log 的 get 权限')
  })
})

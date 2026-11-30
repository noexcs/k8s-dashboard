import { describe, expect, it } from 'vitest'
import { aggregateSaBindings, type BindingListDoc } from './SaBindingsCell'

// 「绑定」列与 SA 详情权限摘要卡同口径——口径回归即两页互相矛盾，锁死匹配规则。
const doc = (ns: string | undefined, name: string, roleRef: { kind?: string; name?: string } | undefined, subjects?: BindingListDoc['subjects']): BindingListDoc =>
  ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name, namespace: ns }, roleRef, subjects }) as BindingListDoc

describe('aggregateSaBindings', () => {
  it('RB subject 省略 namespace = 绑定自身 ns（kubectl auth can-i 口径）', () => {
    const m = aggregateSaBindings([doc('default', 'rb1', { kind: 'Role', name: 'reader' }, [{ kind: 'ServiceAccount', name: 'sa' }])], [])
    expect(m.get('default/sa')).toEqual([{ roleKind: 'Role', roleName: 'reader' }])
  })
  it('RB subject 显式 ns 与绑定 ns 不等 → 不算该 SA 的直绑', () => {
    const m = aggregateSaBindings([doc('default', 'rb1', { kind: 'Role', name: 'r' }, [{ kind: 'ServiceAccount', name: 'sa', namespace: 'other' }])], [])
    expect(m.has('default/sa')).toBe(false)
    expect(m.get('other/sa')).toHaveLength(1)
  })
  it('CRB subject 的 namespace 必填：省略不算', () => {
    const crb = doc(undefined, 'crb1', { kind: 'ClusterRole', name: 'system:discover' }, [{ kind: 'ServiceAccount', name: 'sa' }]) as BindingListDoc
    expect(aggregateSaBindings([], [crb]).size).toBe(0)
  })
  it('CRB subject 指向本 ns → 计入', () => {
    const crb = doc(undefined, 'crb1', { kind: 'ClusterRole', name: 'metrics' }, [{ kind: 'ServiceAccount', name: 'sa', namespace: 'ns1' }])
    expect(aggregateSaBindings([], [crb]).get('ns1/sa')).toEqual([{ roleKind: 'ClusterRole', roleName: 'metrics' }])
  })
  it('roleRef.name 为空的绑定跳过（详情卡同口径，不造无名引用）', () => {
    expect(aggregateSaBindings([doc('default', 'rbX', undefined, [{ kind: 'ServiceAccount', name: 'sa' }])], []).size).toBe(0)
  })
  it('非 SA 主体（Group/User）不计', () => {
    const m = aggregateSaBindings(
      [doc('default', 'rbG', { kind: 'ClusterRole', name: 'cr' }, [{ kind: 'Group', name: 'system:serviceaccounts' }, { kind: 'User', name: 'u' }])],
      [],
    )
    expect(m.size).toBe(0)
  })
  it('同一绑定内同 SA 的 subject 重复只记一行（不虚增计数）', () => {
    const m = aggregateSaBindings(
      [doc('default', 'rbD', { kind: 'Role', name: 'r' }, [{ kind: 'ServiceAccount', name: 'sa' }, { kind: 'ServiceAccount', name: 'sa', namespace: 'default' }])],
      [],
    )
    expect(m.get('default/sa')).toHaveLength(1)
  })
  it('RB + CRB 双侧聚合：同 SA 两行（列表徽章数 = 详情卡行数）', () => {
    const m = aggregateSaBindings(
      [doc('ns1', 'rbA', { kind: 'Role', name: 'rA' }, [{ kind: 'ServiceAccount', name: 'sa' }])],
      [doc(undefined, 'crbB', { kind: 'ClusterRole', name: 'rB' }, [{ kind: 'ServiceAccount', name: 'sa', namespace: 'ns1' }])],
    )
    expect(m.get('ns1/sa')).toEqual([
      { roleKind: 'Role', roleName: 'rA' },
      { roleKind: 'ClusterRole', roleName: 'rB' },
    ])
  })
})

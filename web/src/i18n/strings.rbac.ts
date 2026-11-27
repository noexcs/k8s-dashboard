// rbac 字典：权限绑定面（RB/CRB 双卡、rules 卡、绑定反向引用、SA 权限摘要）。ns = rbac
import type { Entry } from './strings'

export const STRINGS_RBAC: Record<string, Entry> = {
  // ---- 列表列 ----
  'rbac:colRole': { zh: '角色引用', en: 'Role ref' },

  // ---- SA 列表「绑定」列（P2-1，与详情权限摘要卡同口径） ----
  'rbac:colBindings': { zh: '绑定', en: 'Bindings' },
  'rbac:bindingsCount': { zh: '{n} 绑定', en: '{n} bindings' },
  'rbac:bindingsColFailed': { zh: '绑定读取失败', en: 'Failed to list bindings' },

  // ---- 禁用态点名（P2-2）：只点名到 verb+资源级——SSAR 自检参数即文案来源，
  //      面板不反查绑定规则，说不出缺哪条规则，就不编 ----
  'rbac:noVerbOnResource': { zh: '无 {resource} 的 {verb} 权限', en: 'No {verb} permission on {resource}' },

  // ---- RB/CRB 详情双卡 ----
  'rbac:roleRefTitle': { zh: '权限来源', en: 'Role ref' },
  'rbac:subjectsTitle': { zh: '被绑定主体', en: 'Subjects' },
  'rbac:subjectsNone': { zh: '无绑定主体', en: 'No subjects' },

  // ---- Role/ClusterRole rules 卡 ----
  'rbac:rulesCountTitle': { zh: '授权规则（{n}）', en: 'Rules ({n})' },
  'rbac:noRules': { zh: '该角色没有授权规则', en: 'No rules on this role' },

  // ---- 关联 tab：绑定反向引用 ----
  'rbac:boundToTitle': { zh: '被绑定引用', en: 'Referenced by bindings' },
  'rbac:noBindingsRef': { zh: '未被任何绑定引用', en: 'No bindings reference this role' },
  'rbac:moreBindings': { zh: '+{n} 条绑定未显示', en: '+{n} more bindings not shown' },

  // ---- SA 权限摘要卡 ----
  'rbac:saPermsTitle': { zh: '权限摘要', en: 'Permission summary' },
  'rbac:saBindingsCount': { zh: '{n} 条绑定', en: '{n} bindings' },
  'rbac:saNoGrants': { zh: '无显式授权，仅系统默认基线', en: 'No explicit grants, implicit baseline only' },
  'rbac:listFailed': { zh: '{kind} 读取失败：{msg}', en: 'Failed to list {kind}: {msg}' },
  'rbac:roleLookupFailed': { zh: '角色反查失败', en: 'Role lookup failed' },
  'rbac:rulesOf': { zh: '{n} 条规则', en: '{n} rules' },
}

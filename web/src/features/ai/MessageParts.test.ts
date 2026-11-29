// 批准卡降权判据契约测试（round-4 高#1）：前端 DRY_RUN_TOOLS 是后端
// ai-exec/lib/permissions.js 同名集合的镜像——后端对集合外工具忽略 dryRun 直接执行，
// 若这里对任意工具的 dryRun 都降权，「按预览批准 exec_pod」= 直接进容器执行。
// 此文件锁死「只有白名单工具 + dryRun===true 才走只读措辞」。
import { describe, expect, it } from 'vitest'
import { hitsSecretsIntent, isReadOnlyIntent, isSensitiveReadIntent, rolloutActionKey, splitAttachmentBlocks } from './MessageParts'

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

// M1 批准卡第三档（round-4）：读类工具弹到批准卡 = 后端 smart 门拦下的敏感读取，
// 卡片必须说「敏感信息访问需要确认」而非「写操作需要批准」。前端 READ_TOOLS 是后端
// ai-exec/lib/permissions.js 同名集合的镜像，此处锁死判定形状与保守边界。
describe('isSensitiveReadIntent：读类工具弹卡即敏感读', () => {
  it('k8s_get 弹卡恒为敏感读（普通 GET 已被 smart 门自动放行，弹卡只剩 secrets/decodeSecret）', () => {
    expect(isSensitiveReadIntent('k8s_get', { apiPath: '/api/v1/namespaces/default/secrets' })).toBe(true)
    expect(isSensitiveReadIntent('k8s_get', { apiPath: '/api/v1/pods', decodeSecret: true })).toBe(true)
    expect(isSensitiveReadIntent('k8s_get', undefined)).toBe(true)
  })

  it('k8s_request 仅 GET 算读；写方法/缺 method 维持写措辞（与后端 isAutoAllowedGenericRead 同判据）', () => {
    expect(isSensitiveReadIntent('k8s_request', { method: 'GET', apiPath: '/api/v1/secrets/x' })).toBe(true)
    expect(isSensitiveReadIntent('k8s_request', { method: 'DELETE', apiPath: '/api/v1/pods/x' })).toBe(false)
    expect(isSensitiveReadIntent('k8s_request', { method: 'POST' })).toBe(false)
    expect(isSensitiveReadIntent('k8s_request', { apiPath: '/api/v1/pods' })).toBe(false)
    expect(isSensitiveReadIntent('k8s_request', undefined)).toBe(false)
  })

  it('READ_TOOLS 镜像成员防御性命中（wait_rollout 等）；写类工具一律不命中', () => {
    expect(isSensitiveReadIntent('wait_rollout', {})).toBe(true)
    expect(isSensitiveReadIntent('pod_logs', {})).toBe(true)
    expect(isSensitiveReadIntent('delete_resource', { kind: 'Pod', name: 'x' })).toBe(false)
    expect(isSensitiveReadIntent('helm_uninstall', { name: 'r' })).toBe(false)
    expect(isSensitiveReadIntent('exec_pod', { pod: 'p', command: ['ls'] })).toBe(false)
    expect(isSensitiveReadIntent('scale', { replicas: 0 })).toBe(false)
  })
})

// 中#2（round-5）：后端 readOnlySubAction 对命中 secrets 的 dryRun 拒绝免批（写预览
// 响应回显 Secret 当前对象明文，等于免批读明文）。前端 hitsSecretsIntent 镜像其后端
// 排除段——不降权 + 转敏感档，否则批准卡用「只读·不会改动集群」替后端拆台。
describe('hitsSecretsIntent：镜像后端 readOnlySubAction 的 secrets 排除段', () => {
  it('kind=secret 命中（大小写归一）：dryRun 不降权，卡片转敏感档', () => {
    expect(hitsSecretsIntent('delete_resource', { kind: 'Secret', name: 's', ns: 'default' })).toBe(true)
    expect(hitsSecretsIntent('patch_resource', { kind: 'secret', name: 's' })).toBe(true)
    expect(isReadOnlyIntent('delete_resource', { kind: 'Secret', name: 's', ns: 'default', dryRun: true })).toBe(false)
    expect(isReadOnlyIntent('patch_resource', { kind: 'secret', name: 's', dryRun: true })).toBe(false)
    expect(isSensitiveReadIntent('delete_resource', { kind: 'Secret', name: 's', dryRun: true })).toBe(true)
    expect(isSensitiveReadIntent('patch_resource', { kind: 'secret', name: 's', dryRun: true })).toBe(true)
    // 非 secrets 的 kind 不受影响，普通 dryRun 降权照旧
    expect(isReadOnlyIntent('delete_resource', { kind: 'ConfigMap', name: 'c', dryRun: true })).toBe(true)
    expect(isSensitiveReadIntent('delete_resource', { kind: 'ConfigMap', name: 'c', dryRun: true })).toBe(false)
  })

  it('apiPath 段命中含编码等价类：%73ecrets 还原、坏 % 序列保守判敏感、foo-secrets-x 不误伤', () => {
    expect(hitsSecretsIntent('k8s_request', { apiPath: '/api/v1/namespaces/default/secrets/s' })).toBe(true)
    expect(hitsSecretsIntent('k8s_request', { apiPath: '/api/v1/namespaces/default/%73ecrets/s' })).toBe(true)
    // 解码失败（坏 % 序列）= 无法安全判定 → 保守判敏感（与后端同判据）
    expect(hitsSecretsIntent('k8s_request', { apiPath: '/api/v1/namespaces/%zz/secrets/s' })).toBe(true)
    // 段精确匹配：合法命名空间名不误伤（降权通道维持）
    expect(hitsSecretsIntent('k8s_request', { apiPath: '/api/v1/namespaces/foo-secrets-x/configmaps/c' })).toBe(false)
    // 三态贯通：编码等价的 Secret dryRun 不降权 + 转敏感档（写方法也算——后端同样拒免批）
    expect(isReadOnlyIntent('k8s_request', { method: 'DELETE', apiPath: '/api/v1/namespaces/default/%73ecrets/s', dryRun: true })).toBe(false)
    expect(isSensitiveReadIntent('k8s_request', { method: 'DELETE', apiPath: '/api/v1/namespaces/default/%73ecrets/s', dryRun: true })).toBe(true)
    expect(isReadOnlyIntent('k8s_request', { method: 'PATCH', apiPath: '/api/v1/namespaces/default/configmaps/c', dryRun: true })).toBe(true)
    expect(isSensitiveReadIntent('k8s_request', { method: 'DELETE', apiPath: '/api/v1/namespaces/default/configmaps/c', dryRun: true })).toBe(false)
  })

  it('apply_yaml 的 YAML 体含 kind: Secret 命中；普通负载不命中', () => {
    const secretYaml = 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\ndata:\n  token: AAA='
    expect(hitsSecretsIntent('apply_yaml', { yaml: secretYaml })).toBe(true)
    expect(isReadOnlyIntent('apply_yaml', { yaml: secretYaml, dryRun: true })).toBe(false)
    expect(isSensitiveReadIntent('apply_yaml', { yaml: secretYaml, dryRun: true })).toBe(true)
    const cmYaml = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c'
    expect(hitsSecretsIntent('apply_yaml', { yaml: cmYaml })).toBe(false)
    expect(isReadOnlyIntent('apply_yaml', { yaml: cmYaml, dryRun: true })).toBe(true)
    expect(isSensitiveReadIntent('apply_yaml', { yaml: cmYaml, dryRun: true })).toBe(false)
  })

  it('无 dryRun 的 secrets 目标维持写措辞（后端按写走门，卡片不抢跑敏感档）；形状异常保守不命中', () => {
    expect(isSensitiveReadIntent('delete_resource', { kind: 'Secret', name: 's' })).toBe(false)
    expect(isReadOnlyIntent('delete_resource', { kind: 'Secret', name: 's', dryRun: 'true' })).toBe(false)
    expect(hitsSecretsIntent('apply_yaml', null)).toBe(false)
    expect(hitsSecretsIntent('apply_yaml', 'not-an-object')).toBe(false)
  })
})

// r7 新手A：rollout 批准卡后果行按 action 分句——undo 带 revision 必显修订号（「回退到
// 第 {r} 版」句形锁死），四种写动作各有专属后果，status/history 回落泛句。
describe('rolloutActionKey：动作→后果文案映射', () => {
  it('undo 带 revision 用修订号句式，缺省用「上一个版本」句式', () => {
    expect(rolloutActionKey({ action: 'undo', ns: 'default', name: 'web', revision: 7 })).toBe('ai:actRolloutUndoRev')
    expect(rolloutActionKey({ action: 'undo', ns: 'default', name: 'web' })).toBe('ai:actRolloutUndo')
    // revision 只在 undo 有意义；非数字（模型串位）保守回落无版本号句式，不把坏值拼进「第 {r} 版」
    expect(rolloutActionKey({ action: 'undo', revision: '7' })).toBe('ai:actRolloutUndo')
  })

  it('restart/pause/resume 各有专属后果句', () => {
    expect(rolloutActionKey({ action: 'restart', ns: 'default', name: 'web' })).toBe('ai:actRolloutRestart')
    expect(rolloutActionKey({ action: 'pause', ns: 'default', name: 'web' })).toBe('ai:actRolloutPause')
    expect(rolloutActionKey({ action: 'resume', ns: 'default', name: 'web' })).toBe('ai:actRolloutResume')
  })

  it('status/history（只读降权档）与未知 action/形状异常回落泛句', () => {
    expect(rolloutActionKey({ action: 'status', ns: 'default', name: 'web' })).toBe('ai:actRollout')
    expect(rolloutActionKey({ action: 'history', ns: 'default', name: 'web' })).toBe('ai:actRollout')
    expect(rolloutActionKey({ action: 'explode', name: 'web' })).toBe('ai:actRollout')
    expect(rolloutActionKey(undefined)).toBe('ai:actRollout')
    expect(rolloutActionKey('not-an-object')).toBe('ai:actRollout')
  })
})

// ---- 附件块拆卡（chatcn file-card 场景）：正文里的 50KB 附件不得撑爆气泡 ----
// 模板锚取 strings.ai.ts 的 ai:attachmentContent（zh/en 两形），模板漂移时必须原样放行
describe('splitAttachmentBlocks：附件块从正文剥离成卡', () => {
  const zhTpl = '\n\n附件：\n\n### {name}\n```\n{content}\n```'
  const enTpl = '\n\nAttachment:\n\n### {name}\n```\n{content}\n```'
  const tZh = (k: string) => (k === 'ai:attachmentContent' ? zhTpl : '')
  const tEn = (k: string) => (k === 'ai:attachmentContent' ? enTpl : '')

  it('无附件：原样返回，不产生卡', () => {
    const body = '看看这个 Pod 为什么重启'
    expect(splitAttachmentBlocks(body, tZh)).toEqual({ body, files: [] })
  })

  it('单个附件：剥离成卡，正文其余部分保留', () => {
    const body = '帮我看这份 Deployment 哪里不对\n\n附件：\n\n### deploy.yaml\n```\napiVersion: apps/v1\nkind: Deployment\n```\n'
    const { body: rest, files } = splitAttachmentBlocks(body, tZh)
    expect(files).toEqual([{ name: 'deploy.yaml', content: 'apiVersion: apps/v1\nkind: Deployment' }])
    expect(rest).toBe('帮我看这份 Deployment 哪里不对')
  })

  it('多个附件：逐个成卡（send() 给每个附件都拼完整模板，含「附件：」标记）', () => {
    const body = '对比两份配置\n\n附件：\n\n### a.yaml\n```\nkey: a\n```\n\n附件：\n\n### b.yaml\n```\nkey: b\n```'
    const { files } = splitAttachmentBlocks(body, tZh)
    expect(files).toEqual([
      { name: 'a.yaml', content: 'key: a' },
      { name: 'b.yaml', content: 'key: b' },
    ])
  })

  it('英文模板同判据（语言切换后历史消息仍可拆）', () => {
    const body = 'check this\n\nAttachment:\n\n### c.json\n```\n{"k":1}\n```'
    const { body: rest, files } = splitAttachmentBlocks(body, tEn)
    expect(files).toEqual([{ name: 'c.json', content: '{"k":1}' }])
    expect(rest).toBe('check this')
  })

  it('内容自带围栏：非贪婪提前收卡，剩余内容留在正文——宁可变丑不丢内容', () => {
    const body = '\n\n附件：\n\n### doc.md\n```\n# 标题\n```代码```\n尾部还在文件里\n```'
    const { body: rest, files } = splitAttachmentBlocks(body, tZh)
    expect(files[0]?.name).toBe('doc.md')
    // 卡里只收到第一段；被截断的剩余部分必须仍在正文可见
    expect(rest).toContain('尾部还在文件里')
  })

  it('二进制附件行（无围栏结构）不匹配、原样保留', () => {
    const body = '帮忙\n\n附件：photo.png（二进制或超过 50KB，未附内容）'
    expect(splitAttachmentBlocks(body, tZh)).toEqual({ body, files: [] })
  })
})

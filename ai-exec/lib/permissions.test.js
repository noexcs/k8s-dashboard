// 写操作权限门（AI 安全边界）契约测试：node --test lib/permissions.test.js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  READ_TOOLS,
  decideApproval,
  pendingToolCallIds,
  gateWriteTool,
  isReadTool,
  isAutoAllowedGenericRead,
  readOnlySubAction,
  clearPendingForSession,
  allowToolForSession,
  autoAllowedTools,
  clearAutoAllowForSession,
} from './permissions.js'

/** @param {'readonly'|'confirm'|'full'} mode @param {Record<string, unknown>} [extra] */
const baseCtx = (mode, extra = {}) => ({
  mode,
  toolCallId: `tc-${Math.random().toString(36).slice(2)}`,
  sessionId: 's1',
  input: {},
  signal: /** @type {AbortSignal | undefined} */ (undefined),
  notify: () => {},
  ...extra,
})

test('full 模式写工具直通', async () => {
  assert.deepEqual(await gateWriteTool('k8s_apply', baseCtx('full')), { ok: true })
})

test('readonly 模式拒绝写工具且给出可执行指引', async () => {
  const r = await gateWriteTool('k8s_delete', baseCtx('readonly'))
  assert.equal(r.ok, false)
  assert.match(r.reason, /只读/)
})

test('confirm 模式：审批帧 + 批准后续跑', async () => {
  /** @type {Record<string, unknown>[]} */
  const frames = []
  const ctx = baseCtx('confirm', { notify: (/** @type {Record<string, unknown>} */ f) => frames.push(f) })
  const p = gateWriteTool('k8s_delete', ctx)
  // 门挂起期间：已发出审批请求帧（单一 id 空间：approvalId === toolCallId）
  await new Promise((r) => setImmediate(r))
  assert.equal(frames[0]?.type, 'tool-approval-request')
  assert.equal(frames[0]?.approvalId, ctx.toolCallId)
  assert.equal(decideApproval(ctx.toolCallId, true, ctx.sessionId), true)
  assert.deepEqual(await p, { ok: true })
})

test('confirm 模式：拒绝原因可见', async () => {
  const ctx = baseCtx('confirm')
  const p = gateWriteTool('k8s_apply', ctx)
  await new Promise((r) => setImmediate(r))
  decideApproval(ctx.toolCallId, false, ctx.sessionId)
  const r = await p
  assert.equal(r.ok, false)
  assert.match(r.reason, /拒绝/)
})

test('abort 中止未决审批（不泄漏挂起 Promise）', async () => {
  const ac = new AbortController()
  const ctx = baseCtx('confirm', { signal: ac.signal })
  const p = gateWriteTool('k8s_delete', ctx)
  await new Promise((r) => setImmediate(r))
  ac.abort()
  const r = await p
  assert.equal(r.ok, false)
  assert.match(r.reason, /中止/)
  // 已裁决项再裁决 = false
  assert.equal(decideApproval(ctx.toolCallId, true, ctx.sessionId), false)
})

test('会话释放拒绝其全部待批准项', async () => {
  const ctx = baseCtx('confirm', { sessionId: 'gone-session' })
  const p = gateWriteTool('k8s_exec', ctx)
  await new Promise((r) => setImmediate(r))
  clearPendingForSession('gone-session')
  assert.equal((await p).ok, false)
})

test('重复裁决幂等：第二次裁决返回 false，结果不变', async () => {
  const ctx = baseCtx('confirm')
  const p = gateWriteTool('k8s_delete', ctx)
  await new Promise((r) => setImmediate(r))
  assert.equal(decideApproval(ctx.toolCallId, true, ctx.sessionId), true)
  assert.equal(decideApproval(ctx.toolCallId, false, ctx.sessionId), false)
  assert.deepEqual(await p, { ok: true })
})

test('只读工具白名单：读取类直通，写/执行与泛型入口不在白名单', () => {
  assert.equal(isReadTool('list_pods'), true)
  assert.equal(isReadTool('pod_logs'), true)
  assert.equal(isReadTool('diagnose'), true)
  assert.equal(isReadTool('wait_rollout'), true) // 纯 GET 轮询，改后验证闭环不弹卡
  // 写/执行工具（含 drain 排障入口——会驱逐 Pod 故走确认门）
  for (const w of ['k8s_apply', 'k8s_delete', 'scale_workload', 'drain_node', 'exec_pod']) {
    assert.equal(READ_TOOLS.has(w), false, w)
  }
})

test('审批归属校验：他会话不得裁决他人挂起写（toolCallId 可被枚举，归属是唯一防线）', async () => {
  const ctx = baseCtx('confirm')
  const p = gateWriteTool('k8s_delete', ctx)
  await new Promise((r) => setImmediate(r))
  // 错误归属：拒绝且不消耗挂起项
  assert.equal(decideApproval(ctx.toolCallId, true, 'attacker-session'), false)
  // 正确归属仍可放行
  assert.equal(decideApproval(ctx.toolCallId, true, ctx.sessionId), true)
  assert.deepEqual(await p, { ok: true })
})

test('挂起审批集合按会话隔离（ui-message 还原审批卡的依据）', async () => {
  const a = baseCtx('confirm', { sessionId: 'sa' })
  const b = baseCtx('confirm', { sessionId: 'sb' })
  const pa = gateWriteTool('k8s_scale', a)
  const pb = gateWriteTool('k8s_scale', b)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual([...pendingToolCallIds('sa')], [a.toolCallId])
  assert.deepEqual([...pendingToolCallIds('sb')], [b.toolCallId])
  assert.deepEqual([...pendingToolCallIds('sc')], [])
  decideApproval(a.toolCallId, true, 'sa')
  decideApproval(b.toolCallId, true, 'sb')
  await Promise.all([pa, pb])
})

// ---- smart 门：泛型工具非敏感 GET 自动放行（用户决策 2026-11）----
test('isAutoAllowedGenericRead 放行非敏感只读', () => {
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/services' }), true)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/apis/apps/v1/namespaces/default/deployments' }), true)
  assert.equal(isAutoAllowedGenericRead('k8s_request', { method: 'GET', apiPath: '/api/v1/pods?limit=5' }), true)
  // 段精确匹配：含 secrets 字样的命名空间/资源名不误伤
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/foo-secrets-x/configmaps' }), true)
})

test('isAutoAllowedGenericRead 拦 secrets 读取、明文解码与非 GET', () => {
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/secrets' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/default/secrets' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/API/V1/SECRETS' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/configmaps', decodeSecret: true }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_request', { method: 'DELETE', apiPath: '/api/v1/pods' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_request', { apiPath: '/api/v1/pods' }), false)
  // 形状异常一律保守走门
  assert.equal(isAutoAllowedGenericRead('k8s_get', undefined), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', {}), false)
  // F7-P1:WHATWG URL 发送端静默删除控制字符——`secre<LF>ts` 落地就是 secrets 段,
  // 判定必须先剥控制字符（与 assertClusterPath 同归一口径）,否则 confirm 档免批直通
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/prod/secre\nts' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/prod/sec\trets' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_request', { method: 'GET', apiPath: '/api/v1/sec%09rets' }), false)
  // F8-P1:# 片段发送端整体丢弃——`secrets#x` 上线就是 secrets,判定先做片段归一
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/prod/secrets#x' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_request', { method: 'GET', apiPath: '/api/v1/secrets#?limit=500' }), false)
  // F9-P1:name/ns 在 execute 才拼进路径——判定必须复刻拼装,门才看得见最终路径
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/default', name: 'secrets' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1', name: 'secrets' }), false)
  // name 经 encodeURIComponent 无法拼段（%2F 是字面名不是分隔符）;ns 拼装则真实
  // 上线路径含该段——ns='secrets' 命中判据属误伤,多弹一卡保守方向（见 k8sGetFinalPath 注）
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/pods', ns: 'secrets', name: 'web' }), false)
  // 拼装修复不误伤常规单资源读
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/default/configmaps', name: 'web' }), true)
  // F13-P2:/helm 整段免批旁路封死——GET /helm/releases?name= 回 release 全量 values/config 明文
  assert.equal(isAutoAllowedGenericRead('k8s_request', { method: 'GET', apiPath: '/helm/releases?name=web&namespace=prod' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/helm/releases' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/pods', ns: 'default' }), true)
  // 其他工具不受 smart 门影响
  assert.equal(isAutoAllowedGenericRead('delete_resource', { apiPath: '/api/v1/services' }), false)
})

// ---- round-4 高#2：secrets 段判据的编码等价类（smart 门与 dryRun 排除共用判据）----
test('secrets 段判据拦编码等价类（%63rets / 大小写混排 / %2f 拼段），坏编码保守走门', () => {
  // se%63rets：解码还原出 secrets 段，原本会被 smart 门自动放行的 GET 必须走门
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/default/se%63rets' }), false)
  // 大小写混排（编码后与明文两条路都要归一命中）
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/%53ECRETS/my-secret' }), false)
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/SeCrEtS/my-secret' }), false)
  // %2f 不得拼段逃判：原串是一段怪名字，解码后按 / 分段照常命中
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/default%2fsecrets' }), false)
  // 坏 % 序列解码失败=无法安全判定 → 保守判敏感
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/%zz/pods' }), false)
  // 段精确语义不因解码放宽：编码过的 foo-secrets-x 仍是合法目标，放行
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/namespaces/foo-%73ecrets-x/configmaps' }), true)
  // query 先剥再解码：query 里的编码字样不参与判段
  assert.equal(isAutoAllowedGenericRead('k8s_get', { apiPath: '/api/v1/services?label=a%2f%63rets' }), true)
  // dryRun 排除同一判据：编码等价的回显面不免批
  assert.equal(readOnlySubAction('k8s_request', { method: 'PATCH', apiPath: '/api/v1/namespaces/default/se%63rets/s', dryRun: true }), null)
  assert.equal(readOnlySubAction('k8s_request', { method: 'DELETE', apiPath: '/api/v1/namespaces/default%2fsecrets/s', dryRun: true }), null)
  assert.equal(readOnlySubAction('k8s_request', { method: 'PATCH', apiPath: '/api/v1/%zz/configmaps', dryRun: true }), null)
  // 非敏感路径不受影响
  assert.equal(readOnlySubAction('k8s_request', { method: 'PATCH', apiPath: '/api/v1/namespaces/default/configmaps/x', dryRun: true }), 'dryRun')
})

// ---- 写工具只读子动作分级（round-3）----
test('readOnlySubAction 放行 rollout status/history，拦实写动作', () => {
  assert.equal(readOnlySubAction('rollout', { action: 'status', ns: 'default', name: 'web' }), 'status')
  assert.equal(readOnlySubAction('rollout', { action: 'history', ns: 'default', name: 'web', kind: 'StatefulSet' }), 'history')
  for (const action of ['restart', 'undo', 'pause', 'resume']) {
    assert.equal(readOnlySubAction('rollout', { action, ns: 'default', name: 'web' }), null)
    // 实写动作带 dryRun=true 才走 dryRun 分级
    assert.equal(readOnlySubAction('rollout', { action, ns: 'default', name: 'web', dryRun: true }), 'dryRun')
  }
  assert.equal(readOnlySubAction('rollout', { ns: 'default', name: 'web' }), null) // 缺 action 保守走门
})

test('readOnlySubAction 放行 dryRun===true 预览（逐工具白名单）', () => {
  assert.equal(readOnlySubAction('apply_yaml', { yaml: 'apiVersion: v1\nkind: ConfigMap\n', dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('delete_resource', { apiVersion: 'v1', kind: 'ConfigMap', name: 'x', dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('scale', { ns: 'default', name: 'web', replicas: 0, dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('patch_resource', { kind: 'Node', name: 'n1', patch: {}, dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('drain', { node: 'n1', dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('k8s_request', { method: 'PATCH', apiPath: '/api/v1/namespaces/default/configmaps/x', dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('k8s_request', { method: 'DELETE', apiPath: '/api/v1/configmaps/x', dryRun: true }), 'dryRun')
})

test('readOnlySubAction 只认严格 true；不支持 dryRun 的工具塞参数也无效', () => {
  for (const dryRun of [false, 'true', 1, undefined]) {
    assert.equal(readOnlySubAction('scale', { ns: 'default', name: 'web', replicas: 0, dryRun }), null)
  }
  // 后端不支持 --dry-run 的 helm 系 / exec_pod：即使模型自带来 dryRun 字段也不免批
  assert.equal(readOnlySubAction('helm_upgrade', { name: 'r', ns: 'default', dryRun: true }), null)
  assert.equal(readOnlySubAction('helm_uninstall', { name: 'r', ns: 'default', dryRun: true }), null)
  assert.equal(readOnlySubAction('exec_pod', { ns: 'default', pod: 'p', command: ['ls'], dryRun: true }), null)
  assert.equal(readOnlySubAction('disposition_set', { dryRun: true }), null)
  assert.equal(readOnlySubAction('scale', undefined), null)
})

test('readOnlySubAction 拦 secrets 回显面与 POST 子资源', () => {
  assert.equal(readOnlySubAction('k8s_request', { method: 'PATCH', apiPath: '/api/v1/namespaces/default/secrets/s', dryRun: true }), null)
  assert.equal(readOnlySubAction('patch_resource', { kind: 'Secret', name: 's', ns: 'default', patch: {}, dryRun: true }), null)
  assert.equal(readOnlySubAction('delete_resource', { apiVersion: 'v1', kind: 'Secret', name: 's', ns: 'default', dryRun: true }), null)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: 'kind: Secret\nmetadata:\n  name: s\n', dryRun: true }), null)
  // GET 由 smart 门处理（含 secrets 拦截），不经此分级；POST 子资源语义不可靠维持弹卡
  assert.equal(readOnlySubAction('k8s_request', { method: 'GET', apiPath: '/api/v1/services', dryRun: true }), null)
  assert.equal(readOnlySubAction('k8s_request', { method: 'POST', apiPath: '/api/v1/namespaces/default/serviceaccounts/sa/token', dryRun: true }), null)
})

test('confirm 档：只读子动作不发审批帧直接放行；实写动作仍弹卡', async () => {
  let frames = 0
  const ok = await gateWriteTool('rollout', baseCtx('confirm', {
    sessionId: 'sro', toolCallId: 'ro1', input: { action: 'status', ns: 'default', name: 'web' },
    notify: () => { frames++ },
  }))
  assert.deepEqual(ok, { ok: true })
  const pg = gateWriteTool('rollout', baseCtx('confirm', {
    sessionId: 'sro', toolCallId: 'ro2', input: { action: 'restart', ns: 'default', name: 'web' },
    notify: () => { frames++ },
  }))
  assert.deepEqual(await gateWriteTool('scale', baseCtx('confirm', {
    sessionId: 'sro', toolCallId: 'ro3', input: { ns: 'default', name: 'web', replicas: 3, dryRun: true },
    notify: () => { frames++ },
  })), { ok: true })
  assert.equal(frames, 1) // 只有 restart 发了 approval-request 帧
  assert.deepEqual([...pendingToolCallIds('sro')], ['ro2']) // 挂起队列里只有实写动作
  assert.equal(decideApproval('ro2', true, 'sro'), true)
  assert.deepEqual(await pg, { ok: true })
})

test('readonly 档只读子动作仍拒绝（收紧契约与 smart 门同口径）；full 档不受影响', async () => {
  const ro = await gateWriteTool('rollout', baseCtx('readonly', { input: { action: 'status', ns: 'default', name: 'web' } }))
  assert.equal(ro.ok, false)
  assert.deepEqual(await gateWriteTool('rollout', baseCtx('full', { input: { action: 'status', ns: 'default', name: 'web' } })), { ok: true })
})

// ---- 会话级同类自动放行（批准卡第三键）----
test('autoAllow：授权后同名工具免批，他名仍走门；档位清空', async () => {
  allowToolForSession('saa', 'scale')
  // 他名工具的挂起门：起 gate 后立刻拒绝收敛（不 await 挂起态，避免测试死等）
  const pg = gateWriteTool('delete_resource', {
    mode: 'confirm', sessionId: 'saa', toolCallId: 'g1', input: {}, signal: undefined,
    notify: () => {}, onPause: undefined,
  })
  const pass = await gateWriteTool('scale', {
    mode: 'confirm', sessionId: 'saa', toolCallId: 'g2', input: {}, signal: undefined,
    notify: () => {}, onPause: undefined,
  })
  assert.equal(pass.ok, true) // 同名直接放行，不发审批帧
  // F10/F11:autoAllow 名单命中后,Secret 目标仍走门——判据按工具真实参数形态
  // （patch_resource 是 kind+ns+name,无 apiPath;F10 首版用 apiPath 用例属假阳）
  allowToolForSession('saa', 'patch_resource')
  const drySec = gateWriteTool('patch_resource', {
    mode: 'confirm', sessionId: 'saa', toolCallId: 'g-sec', input: { apiVersion: 'v1', kind: 'Secret', ns: 'prod', name: 's1', patch: { data: {} }, dryRun: true }, signal: undefined,
    notify: () => {}, onPause: undefined,
  })
  assert.equal(decideApproval('g-sec', false, 'saa'), true) // 进了待批准队列=没免批
  assert.equal((await drySec).ok, false)
  // 同工具非敏感目标照常免批（dryRun 只读子动作路径,不误伤）
  const dryCm = await gateWriteTool('patch_resource', {
    mode: 'confirm', sessionId: 'saa', toolCallId: 'g-cm', input: { apiVersion: 'v1', kind: 'ConfigMap', ns: 'prod', name: 'c1', patch: {}, dryRun: true }, signal: undefined,
    notify: () => {}, onPause: undefined,
  })
  assert.equal(dryCm.ok, true)
  // F11-P1 直测判据：kind 型与 yaml 型 Secret 目标不得命中只读子动作免批
  assert.equal(readOnlySubAction('patch_resource', { kind: 'Secret', ns: 'prod', name: 's1', dryRun: true }), null)
  assert.equal(readOnlySubAction('delete_resource', { kind: 'Secret', ns: 'prod', name: 's1', dryRun: true }), null)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: s1', dryRun: true }), null)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c1', dryRun: true }), 'dryRun')
  // F13-P2:YAML 全书写形态等价类(冒号前空格/JSON 流式/引号键)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: '{"kind": "Secret", "metadata": {"name": "s1"}}', dryRun: true }), null)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: '{"kind":"Secret"}', dryRun: true }), null)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: 'kind : Secret', dryRun: true }), null)
  assert.equal(readOnlySubAction('apply_yaml', { yaml: "kind: 'Secret'", dryRun: true }), null)
  // 不误伤:正文含 kind: Secretish 词样的普通清单、somekind 键
  assert.equal(readOnlySubAction('apply_yaml', { yaml: 'kind: ConfigMap\ndata:\n  note: somekind : Secrets are fun', dryRun: true }), 'dryRun')
  assert.equal(readOnlySubAction('patch_resource', { kind: 'Deployment', ns: 'prod', name: 'web', dryRun: true }), 'dryRun')
  assert.equal(decideApproval('g1', false, 'saa'), true) // 他名仍进待批准队列
  assert.equal((await pg).ok, false)
  // F14-P2:免询名单入路同样不得放行 /helm——smart 门（isAutoAllowedGenericRead）
  // 拦下后落 gate，autoAllow 逐次复查曾不含 /helm，PoC 实跑把 release values/config
  // 明文免批复活（「敏感面永不进名单」契约违背）。独立会话 id：不污染 saa 名单断言
  allowToolForSession('helm-gate', 'k8s_get')
  const helmList = gateWriteTool('k8s_get', {
    mode: 'confirm', sessionId: 'helm-gate', toolCallId: 'g-helm', input: { apiPath: '/helm/releases?name=web&namespace=prod' }, signal: undefined,
    notify: () => {}, onPause: undefined,
  })
  assert.equal(decideApproval('g-helm', false, 'helm-gate'), true)
  assert.equal((await helmList).ok, false)
  clearAutoAllowForSession('helm-gate')
  // readonly 档不受 autoAllow 影响
  const ro = await gateWriteTool('scale', {
    mode: 'readonly', sessionId: 'saa', toolCallId: 'g3', input: {}, signal: undefined,
    notify: () => {}, onPause: undefined,
  })
  assert.equal(ro.ok, false)
  // patch_resource 的 secrets 请求走门不改名单——免询授权仍有效，只是敏感目标逐次弹卡
  assert.deepEqual(autoAllowedTools('saa'), ['scale', 'patch_resource'])
  clearAutoAllowForSession('saa')
  assert.deepEqual(autoAllowedTools('saa'), [])
})

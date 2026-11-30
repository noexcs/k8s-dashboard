// @ts-check
/**
 * 工具执行权限层（三档，前端输入框可选，随每次 /chat 下发）：
 * - readonly 只读：仅只读工具可执行；写/执行工具直接拒绝（error 结果回给模型，
 *   模型据此改走只读路径或向用户说明）
 * - confirm 写确认（默认）：只读工具直接执行；写/执行工具执行前挂起等用户批准——
 *   经 notify 发 AI SDK 原生 `tool-approval-request` chunk → 前端渲染批准卡
 *   （useChat 原生 addToolApprovalResponse）→ 前端自动重发 /chat 请求
 *   （body 携带 approvals[]）→ server 的续流处理器 resolve 挂起的门，
 *   同一 SSE 协议把工具结果与后续回复流回（见 server.js handleApprovalContinuation）；
 *   写工具中确定无副作用的只读子动作（rollout status/history、dryRun=All 预览等）
 *   免弹卡直接执行并照常记审计（readOnlySubAction，判据取实际下发的 params）
 * - full 完全权限：全部工具直接执行
 *
 * 挂起语义（spec：AI SDK 原生审批是请求级续流）：
 * - 门挂起时先写 approval-request chunk，再调 onPause：服务端据此提前收尾当前 SSE
 *   （finish 帧 + [DONE]），但 pi run 保持 parked（工具 promise 未决，session 存活）
 * - 写类工具全部 sequential 执行（tools.js），同 session 同时至多一个挂起门，
 *   不存在"多张审批卡同时等待"
 * - 会话释放 / run 中止时未决批准一并拒绝，不留悬挂 promise
 *
 * 执行点 = 每个工具 execute 的包装（pi SDK 的 ToolDefinition 无权限钩子）。
 * 模式是每会话可变状态（server.js 在每次 /chat 前更新，工具执行时读取）；
 * 会话释放 / run 中止时未决批准一并拒绝，不留悬挂 promise。
 */

/** @typedef {'readonly' | 'confirm' | 'full'} PermissionMode */

import { effective } from './overrides.js'
import { insertNs } from './tools-helpers.js'
import { record as auditRecord } from './audit.js'
import { notify } from './notify.js'

export const PERMISSION_MODES = ['readonly', 'confirm', 'full']

/** 只读工具（任何模式都直接执行）。其余为写/执行工具；
 *  k8s_get/k8s_request 是泛型 API 入口，按「smart 门」管控（用户决策 2026-11）：
 *  非敏感路径的 GET 直接执行，secrets 读取与非 GET 一律走批准门——此前整类
 *  按写管控，实测 confirm 模式下连读一个 Service 都弹批准卡，任务寸步难行。
 *  drain 虽是排障入口，但会驱逐 Pod，走写确认门。
 *  ⚠ 前端批准卡「敏感读」措辞档镜像此集合（web/src/features/ai/MessageParts.tsx 的
 *  READ_TOOLS + isSensitiveReadIntent，round-4 M1）；增删成员两处同步，否则弹卡文案
 *  与实际执行强度分岔。 */
export const READ_TOOLS = new Set([
  'cluster_overview',
  'top',
  'list_pods',
  'get_pod',
  'pod_logs',
  'list_events',
  'list_deployments',
  'helm_releases',
  'node_view',
  'diff_yaml',
  'diagnose',
  'inspect_report',
  // 纯 GET 轮询（tools-deploy.js 实现核对：只 get() 到收敛），描述即宣称「只读无需审批」，
  // 此前漏收白名单导致「改后验证」闭环也要弹一张批准卡
  'wait_rollout',
])

/**
 * smart 门：泛型工具（k8s_get/k8s_request）的自动放行判定。
 * 放行 = 该次调用确定是「非敏感路径的只读」：
 * - k8s_get 天然 GET，但 decodeSecret=true 是明示要 Secret 明文，必走门；
 * - k8s_request 仅 GET 可放行（写方法一律走门）；
 * - 路径按完整段命中 secrets 即敏感（k8s 复数资源名；单复数/大小写不敏感，
 *   段精确匹配避免误伤 foo-secrets-x 命名空间名之类合法目标）。
 * serviceaccounts 的 token 读取是 POST 子资源 → 走非 GET 分支被拦，无需单列。
 * @param {string} name
 * @param {unknown} params execute 的 params（形状异常一律保守走门）
 * @returns {boolean}
 */
export function isAutoAllowedGenericRead(name, params) {
  if (name !== 'k8s_get' && name !== 'k8s_request') return false
  const p = /** @type {{ apiPath?: unknown; method?: unknown; decodeSecret?: unknown }} */ (
    params && typeof params === 'object' ? params : {}
  )
  if (typeof p.apiPath !== 'string' || !p.apiPath) return false
  // F13-P2:/helm 透传面整段走门——assertClusterPath 的白名单含 /helm,而
  // `GET /helm/releases?name=&namespace=` 返回 release 全量 values/config(明文凭据
  // 常见);专用 helm_releases 只回摘要不构成此面,泛型读是该泄漏的唯一通道。
  const wirePath = (name === 'k8s_get' ? k8sGetFinalPath(params) : p.apiPath).split('?')[0] ?? ''
  if (hitsHelmPath(wirePath)) return false
  if (name === 'k8s_request' && p.method !== 'GET') return false
  if (p.decodeSecret === true) return false
  // F9-P1:k8s_get 判最终路径（name/ns 是 execute 才拼的,旧判定看不见）;
  // k8s_request 无拼装段,apiPath 即上线路径
  return !hitsSecretsSegment(wirePath)
}

/**
 * /helm 透传面敏感判据(F13-P2/F14-P2 共用单一实现):release 的 values/config 是
 * 明文凭据常见载体,泛型读与免询名单两条入路都必须走门——两抄判据曾只进 smart 门,
 * autoAllow 入路把该面原样复活(F14 实跑)。
 * @param {string} path 上线最终路径(可含 query,自行剥)
 * @returns {boolean}
 */
function hitsHelmPath(path) {
  const p0 = (path ?? '').split('?')[0] ?? ''
  return p0 === '/helm' || p0.startsWith('/helm/')
}

/**
 * k8s_get 最终上线路径（复刻 tools-helm.js execute 的拼装，F9-P1）：
 * 判定曾只看 apiPath，而 name/ns 是判定之后才拼进去的——
 * {apiPath:'/api/v1', name:'secrets'} 免批直读 SecretList。F7/F8 归一化修的是
 * 「字符串等价类」，这一发是「判定输入不完整」：门必须看见 execute 真正请求的路径。
 * 判不准一律落敏感面（多弹一卡与既有「保守走门」同向；ns='secrets' 这类命名空间
 * 名误伤同样只多弹卡）。
 * @param {unknown} params
 * @returns {string}
 */
function k8sGetFinalPath(params) {
  const p = /** @type {{ apiPath?: unknown; ns?: unknown; name?: unknown }} */ (
    params && typeof params === 'object' ? params : {}
  )
  let path = typeof p.apiPath === 'string' ? p.apiPath : ''
  if (path && !path.startsWith('/')) path = `/${path}`
  if (typeof p.ns === 'string' && p.ns && !path.includes('/namespaces/')) path = insertNs(path, p.ns)
  if (typeof p.name === 'string' && p.name) path = `${path}/${encodeURIComponent(p.name)}`
  return path
}

/**
 * secrets 段判据（smart 门与 dryRun 排除共用，round-4 高#2）：
 * 先剥 query 再对「原串 + decodeURIComponent 解码串」分别分段判定，任一按
 * 完整段命中 secrets（split('/') 精确段比较、小写归一，非子串——foo-secrets-x
 * 这类合法命名空间名不误伤）即敏感。解码串兜编码等价类：%63rets 还原出
 * secrets 段、%2f 拼段（原串里是一段怪名字，解码后按 / 切开照常命中）。
 * 解码失败（坏 % 序列）= 无法安全判定 → 保守判敏感走门，宁可多弹卡。
 * @param {string} apiPath
 * @returns {boolean} true = 命中 secrets 段（敏感，走批准门）
 */
function hitsSecretsSegment(apiPath) {
  const raw = apiPath.split('?')[0] ?? ''
  // F7-P1 + F8-P1:发送端（WHATWG URL）会静默删除控制字符并丢弃 # 之后的片段——
  // `secre<LF>ts`、`secrets#x` 在上线时都是 secrets 段,判定必须做同一归一。
  // 借 URL pathname 一步完成两类归一（与 assertClusterPath 同口径,后者已直接拒 #）
  /** @param {string} s @returns {string | null} */
  const wire = (s) => {
    try {
      // 只剥控制字符;# 交给 URL 解析截断——把 # 直接删掉会把片段内容粘回段名
      // （secrets#x → secretsx 反而漏判）
      return new URL(`http://k${s.replace(/[\x00-\x20\x7f]/g, '')}`).pathname
    } catch {
      return null
    }
  }
  /** @param {string | null} s @returns {boolean} */
  const hit = (s) => s !== null && s.toLowerCase().split('/').includes('secrets')
  if (hit(wire(raw)) || hit(raw)) return true
  try {
    // 解码串同样剥控制字符与 #（%09/%23 解出的字符:执行端已被 % 闸拒,判定端保守
    // 收紧只会多弹卡,与「解码失败保守走门」同向）
    return hit(wire(decodeURIComponent(raw))) === true
  } catch {
    return true
  }
}

/** @param {string} name @returns {boolean} */
export function isReadTool(name) {
  return READ_TOOLS.has(name)
}

/**
 * 「目标是 Secret」统一判据（F11-P1）：写类工具的真实入参形态三种——
 * apiPath（k8s_request）、kind+ns+name（patch/delete_resource，路径 execute 才拼）、
 * yaml 文本（apply_yaml 多文档）。旧判据只认 apiPath，autoAllow 或 dryRun 免批
 * 遇上 kind 型 `{kind:'Secret', dryRun:true}` 双双放行，dryRun=All 回显体直接
 * 外带 Secret 明文。与前端批准卡镜像 hitsSecretsIntent（MessageParts.tsx，早已
 * 三分全判）同构，两处注释互指防漂移。
 * @param {unknown} params
 * @returns {boolean}
 */
function hitsSecretsTarget(params) {
  const o = /** @type {Record<string, unknown>} */ (params && typeof params === 'object' ? params : {})
  if (typeof o.apiPath === 'string' && hitsSecretsSegment(o.apiPath)) return true
  if (typeof o.kind === 'string' && o.kind.toLowerCase() === 'secret') return true
  // F13-P2:YAML 键的可书写形态全覆盖——`kind: Secret`/`kind : Secret`(冒号前空格)/
  // JSON 流式 `{"kind":"Secret"}`(YAML 1.2 合法)/单引号;旧正则只认 `kind:\s*`
  if (typeof o.yaml === 'string' && /["']?\bkind\b["']?\s*:\s*["']?Secret\b/.test(o.yaml)) return true
  return false
}

/**
 * 写工具的「只读子动作」分级（用户决策 2026-11 round-3）：
 * 写类工具里确定不改集群的调用形态，confirm 档不再弹批准卡，直接执行。
 * 判据只取 execute 实际收到的 params（= 最终打到 apiserver 的那份参数，
 * dryRun=All 由 apiserver 强制不落盘），不信模型回复里的自述。
 * 免批不等于免账：命中项由 gateWriteTool 记审计，verb 带 `:子动作` 后缀可筛。
 *
 * 白名单（逐工具实现核对过，风险自审见 /tmp/kcts-goal/round-3-fix/exec.md）：
 * - rollout action=status/history：纯 GET 读对象/RS/CR 列表，零写请求；
 * - DRY_RUN_TOOLS 且 dryRun===true：实现一律透传 dryRun=All（drain 为自实现
 *   dryRun：只算 wouldEvict 清单，不 cordon 不发 Eviction）；
 * - secrets 目标排除：dryRun 写预览的响应体回显当前对象，对 Secret 而言
 *   等于免批读明文——与 smart 门同一防线，宁可多弹卡。
 * 未收进来的（exec_pod、helm 系无后端 dryRun、rollout 实写动作等）维持弹卡。
 * @param {string} name
 * @param {unknown} params execute 的 params（形状异常一律保守走门）
 * @returns {string | null} 命中的只读子动作标签；null = 按写管控
 */
export function readOnlySubAction(name, params) {
  const p = /** @type {Record<string, unknown>} */ (params && typeof params === 'object' ? params : {})
  if (name === 'rollout' && (p.action === 'status' || p.action === 'history')) return String(p.action)
  if (!DRY_RUN_TOOLS.has(name) || p.dryRun !== true) return null
  // 响应回显敏感面的 dryRun：走门（F11-P1：统一三分判据 apiPath/kind/yaml,含编码
  // 等价类——kind 型 patch_resource 的 Secret dryRun 曾靠无 apiPath 漏过此闸）
  // ⚠ 前端批准卡镜像本排除段（web/src/features/ai/MessageParts.tsx hitsSecretsIntent +
  // isReadOnlyIntent/isSensitiveReadIntent，round-5 中#2），改这几行必须同步那边，两处注释互指防漂移
  if (hitsSecretsTarget(p)) return null
  if (name === 'k8s_request') {
    // 只放行写方法 PATCH/PUT/DELETE 的 dryRun：GET 已由 smart 门处理（含 secrets 拦截，
    // GET+secrets+dryRun 不得从这里绕过）；POST 子资源（tokenrequests/proxy/bind 等）
    // 的 dryRun 语义不保证无副作用，维持弹卡
    if (p.method !== 'PATCH' && p.method !== 'PUT' && p.method !== 'DELETE') return null
  }
  return 'dryRun'
}

/** 支持服务端 dryRun=All 的写工具（逐工具核对 execute 实现：params.dryRun 为 true 时必发 dryRun=All）。
 *  ⚠ 前端批准卡降权判定镜像此集合（web/src/features/ai/MessageParts.tsx 的 DRY_RUN_TOOLS +
 *  k8s_request 的 method 条件），改这里必须同步改那边，两处注释互指防漂移（round-4 高#1）。 */
const DRY_RUN_TOOLS = new Set(['apply_yaml', 'delete_resource', 'scale', 'patch_resource', 'rollout', 'drain', 'k8s_request'])

/** 每会话可变权限状态（mode 由 server.js 在每次 /chat 前更新） */
/** @param {PermissionMode} [mode] @returns {{ mode: PermissionMode }} */
export function createPermState(mode = 'confirm') {
  return { mode }
}

/**
 * 会话级同类工具自动放行（批准卡第三键「批准且本会话不再询问该工具」，
 * 用户决策 2026-11——AI 多步写任务逐卡点批准是产品核心卖点反模式）。
 * 边界：confirm 档生效；readonly 一律拒绝不受影响；会话释放即清空；
 * secrets/decodeSecret 在进 gateWriteTool 之前就被 smart 门拦下，autoAllow
 * 放不到 secrets（tools.js 先 smart 后 gate 的顺序即防线）。
 * @type {Map<string, Set<string>>}
 */
const autoAllow = new Map()

/** @param {string} sessionId @param {string} toolName */
export function allowToolForSession(sessionId, toolName) {
  const s = autoAllow.get(sessionId) ?? new Set()
  s.add(toolName)
  autoAllow.set(sessionId, s)
}

/** 某会话当前的同类自动放行清单（前端展示/审计用） */
/** @param {string} sessionId @returns {string[]} */
export function autoAllowedTools(sessionId) {
  return [...(autoAllow.get(sessionId) ?? [])]
}

/** 清空某会话同类自动放行（权限档变更=用户收紧授权动作，白名单随之作废） */
/** @param {string} sessionId */
export function clearAutoAllowForSession(sessionId) {
  autoAllow.delete(sessionId)
}

/**
 * 待批准队列：toolCallId → { sessionId, settle }。
 * settle(approved) 由 decideApproval / 中止 / 会话释放触发（幂等，见 gateWriteTool 内 settled 标记）。
 * 元数据（toolName/cluster/expiresAt）供 FAB 待批准角标与审计 deny 反查——「等你批准」是值班真待办，
 * 不能只活在闭包里（切窗口即从产品消失）。
 * @type {Map<string, { sessionId: string; toolName: string; cluster: string; expiresAt: number; settle: (approved: boolean, note?: string) => void }>}
 */
const pending = new Map()

/** 挂起审批超时（毫秒）：防止无人裁决的 parked run 永久占用会话 */
/** 面板深链（PANEL_BASE_URL 未配时返回 undefined，消息不带链接）：webhook 点击直达裁决现场 */
/** @param {{ cluster?: string, sessionId?: string }} ctx */
function panelDeepLink(ctx) {
  const base = effective('panelBaseUrl')
  if (!base || !ctx.cluster || !ctx.sessionId) return undefined
  return `${base}/c/${encodeURIComponent(ctx.cluster)}/ai?session=${encodeURIComponent(ctx.sessionId)}`
}

export const APPROVAL_TTL_MS = 10 * 60_000

/**
 * 写/执行工具的权限闸门（只读工具调用方跳过，不走这里）。
 * @param {string} toolName
 * @param {{ mode: PermissionMode, sessionId: string, toolCallId: string, input: unknown, cluster?: string,
 *          signal: AbortSignal | undefined,
 *          notify: (chunk: Record<string, unknown>) => void,
 *          onPause?: () => void }} ctx
 * @returns {Promise<{ ok: true } | { ok: false; reason: string }>}
 */
export function gateWriteTool(toolName, ctx) {
  if (ctx.mode === 'full') return Promise.resolve({ ok: true })
  if (ctx.mode === 'readonly') {
    return Promise.resolve({
      ok: false,
      reason: `当前权限模式为「只读」，不允许执行写/执行操作 ${toolName}。只读档可用的查询工具：${[...READ_TOOLS].join('、')}（清单外资源无通用 GET）；如需更多能力请提示用户切换权限模式后重试。`,
    })
  }
  // confirm：写工具的只读子动作（rollout status/history、dryRun=All 预览）确定不改集群，
  // 不弹卡直接执行；免批不免账，verb 带 `:子动作` 后缀进审计（tools.js 的写账面对
  // dryRun 本就不留痕，rollout status 的条目属既有口径，见 exec.md 风险自审）。
  // readonly 档不放行（与 smart 门同口径：用户显式收紧的契约，写类工具整体拒绝）。
  const p = /** @type {Record<string, unknown>} */ (ctx.input && typeof ctx.input === 'object' ? ctx.input : {})
  const ro = readOnlySubAction(toolName, ctx.input)
  if (ro) {
    const target =
      [p.ns ?? p.namespace, p.name].filter((/** @type {unknown} */ v) => typeof v === 'string').join('/') ||
      (typeof p.apiPath === 'string' ? p.apiPath : typeof p.node === 'string' ? p.node : '')
    try {
      auditRecord({
        source: 'ai',
        actor: ctx.sessionId,
        cluster: ctx.cluster ?? '',
        mode: ctx.mode,
        verb: `${toolName}:${ro}`,
        ...(target ? { target } : {}),
        summary: ro === 'dryRun' ? '只读子动作（dryRun 预览），免批准执行' : '只读子动作（状态/历史查询），免批准执行',
      })
    } catch { /* 审计失败不拦执行 */ }
    return Promise.resolve({ ok: true })
  }
  // 再查会话级同类自动放行（批准卡第三键授权过），未命中才发审批帧。
  // 但敏感面永不进名单（F3-P2）：名单按工具名匹配，泛型读工具（k8s_get/k8s_request）
  // 一旦因普通读取进名单，后续读 Secret 明文/decodeSecret/同路径写都不弹卡——
  // smart 门只放行非敏感 GET，敏感读恰恰全落在这条 gate 路径上，注释里的承诺此前未实现。
  const auto = autoAllow.get(ctx.sessionId)
  if (auto?.has(toolName)) {
    // F9-P1:k8s_get 用最终拼装路径判敏感——名单按工具名匹配,判定看不见 name 拼装
    // 时「普通读取进名单 → 后续 name:'secrets' 直读」整类失效
    const ap = toolName === 'k8s_get' ? k8sGetFinalPath(p) : typeof p.apiPath === 'string' ? p.apiPath : ''
    // F10/F11:secrets 判据与工具类型解耦,且按工具真实参数形态判（apiPath/kind/
    // yaml 三分,见 hitsSecretsTarget）——只看 apiPath 对 kind 型写工具恒不命中
    // F14-P2:/helm 与 smart 门同口径进复查——免询名单不得成为 release 明文旁路
    const sensitive = hitsSecretsTarget({ ...p, apiPath: ap }) || hitsHelmPath(ap) || p.decodeSecret === true
      || (toolName === 'k8s_request' && String(p.method ?? 'GET').toUpperCase() !== 'GET')
    if (!sensitive) return Promise.resolve({ ok: true })
  }
  return new Promise((resolve) => {
    /** @type {boolean} */
    let settled = false
    /** @type {NodeJS.Timeout} */
    let ttl
    /** @param {boolean} ok @param {string} [reason] */
    let settle = (ok, reason) => {
      if (settled) return
      settled = true
      clearTimeout(ttl)
      pending.delete(ctx.toolCallId)
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort)
      resolve(ok ? { ok: true } : { ok: false, reason: reason || '操作未执行' })
    }
    const onAbort = () => {
      // 中止同样是审批的结局：FAB 角标无声减一而账面无痕 = 「全账」声明破功
      try {
        auditRecord({ source: 'ai', actor: ctx.sessionId, cluster: ctx.cluster ?? '', verb: 'expired', target: toolName, summary: '运行中止，未决审批作废' })
      } catch { /* 审计失败不拦收敛 */ }
      settle(false, '操作已中止，未执行')
    }
    if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true })
    // 挂起审批 TTL：用户刷新/关页后无人裁决，run 不能永久 parked 堵死会话——超时按拒绝收敛。
    // 超时也是账面事件（与手动 deny 同权进审计）：交班 MD 预告的「未裁决将自动拒绝」必须可查
    ttl = setTimeout(() => {
      try {
        auditRecord({ source: 'ai', actor: ctx.sessionId, cluster: ctx.cluster ?? '', verb: 'expired', target: toolName, summary: '审批超时（10 分钟未裁决），已自动拒绝' })
      } catch { /* 审计失败不拦收敛 */ }
      notify(`[K8S] ${ctx.cluster ?? ''} 的写审批「${toolName}」10 分钟无人裁决，已自动拒绝`, panelDeepLink(ctx))
      settle(false, '审批超时（10 分钟未裁决），已自动拒绝；如仍需执行请重新发起')
    }, APPROVAL_TTL_MS)
    // 挂起过半（5 分钟）仍无人裁决即提醒：等 TTL 到点才发现 = 值班干预已经失败过一次
    const nudge = setTimeout(() => notify(`[K8S] ${ctx.cluster ?? ''} 的写审批「${toolName}」已挂起 5 分钟，5 分钟后将自动拒绝`, panelDeepLink(ctx)), APPROVAL_TTL_MS / 2)
    nudge.unref()
    const _origSettle = settle
    settle = (/** @type {boolean} */ ok, /** @type {string | undefined} */ reason) => {
      clearTimeout(nudge)
      _origSettle(ok, reason)
    }
    pending.set(ctx.toolCallId, {
      sessionId: ctx.sessionId,
      toolName,
      cluster: ctx.cluster ?? '',
      expiresAt: Date.now() + APPROVAL_TTL_MS,
      // 拒绝理由（「拒绝并说明」）进 tool result：模型据此收敛，不再重提同一写操作
      settle: (approved, note) => settle(approved, approved ? undefined : note ? `用户拒绝了该操作，理由：${note}` : '用户拒绝了该操作'),
    })
    // approvalId 直接用 toolCallId（单一 id 空间：客户端 part.approval.id === part.toolCallId）
    ctx.notify({
      type: 'tool-approval-request',
      approvalId: ctx.toolCallId,
      toolCallId: ctx.toolCallId,
      reason: `写/执行操作 ${toolName} 将直接生效于集群；10 分钟未裁决自动拒绝`,
    })
    // 服务端提前收尾当前 SSE（run 保持 parked，等审批续流请求 resolve 本门）
    ctx.onPause?.()
  })
}

/**
 * F30-P2:审批卡归属账本——toolCallId → 发卡的 assistant messageId 集合（有界 FIFO）。
 * SDK 续流只认请求目标消息里的 toolCall:对**别条消息**的陈卡回写 tool-output-denied
 * 会让 state.getToolInvocation 直接 throw,整条续流掐死(连本次真该裁决的活卡一起挂)。
 * 续流据此判「这张卡是否属于本次合并目标消息」;未知(服务重启/账本溢出)按同消息放行,
 * 维持 F28 修复的主路径(点自己的超时候补卡必须能解冻)。
 * F33-P2:值改集合——刷新后 GET /sessions 把卡重编进 uimsg-N 行、旧标签页仍持发卡流
 * id,同一张卡合法归属不止一个 id;单值覆写会让另一页的活卡被误 suppress
 * (写已真实执行、UI 谎报失败——实跑帧序无 tool-output-\* 即证)。归属只增不替。
 */
const approvalOwner = new Map()
const OWNER_CAP = 500
/** @param {string} toolCallId @param {string | null} messageId */
export function noteApprovalOwner(toolCallId, messageId) {
  if (!toolCallId || !messageId) return
  if (!approvalOwner.has(toolCallId)) {
    if (approvalOwner.size >= OWNER_CAP) approvalOwner.delete(approvalOwner.keys().next().value)
    approvalOwner.set(toolCallId, new Set())
  }
  approvalOwner.get(toolCallId).add(messageId)
}
/** 归属未知返回 undefined;同消息判定见 server.js sameTurnApproval @param {string} toolCallId */
export function approvalOwnerOf(toolCallId) {
  return approvalOwner.get(toolCallId)
}

/**
 * 裁决入口（由审批续流请求触发：POST /chat body.approvals[]）。
 * sessionId 必须与挂起项归属一致——toolCallId 可经 GET /ai/sessions* 枚举获得，
 * 不校验归属等于任何能达 /ai 的客户端都能批准他人会话的写操作。
 * @param {string} toolCallId @param {boolean} approved @param {string} sessionId
 * @returns {boolean} false = 无此待批准项（已裁决/已中止/已过期/归属不符）
 */
/** @param {string} toolCallId @param {boolean} approved @param {string} sessionId @param {string} [note] 拒绝理由（「拒绝并说明」） */
export function decideApproval(toolCallId, approved, sessionId, note) {
  const p = pending.get(toolCallId)
  if (!p || p.sessionId !== sessionId) return false
  p.settle(approved, note)
  return true
}

/** 全局待批准项（FAB 角标 / deny 审计反查 toolName 用） */
export function pendingItems() {
  return [...pending.entries()].map(([toolCallId, p]) => ({
    toolCallId,
    sessionId: p.sessionId,
    toolName: p.toolName,
    cluster: p.cluster,
    expiresAt: p.expiresAt,
  }))
}

/**
 * 某会话当前挂起审批的 toolCallId 集合（重开会话时 ui-message 用它把
 * 「已发出但无结果」的 toolCall part 还原成 approval-requested，审批卡可恢复）。
 * @param {string} sessionId @returns {Set<string>}
 */
export function pendingToolCallIds(sessionId) {
  const ids = new Set()
  for (const [id, p] of pending) if (p.sessionId === sessionId) ids.add(id)
  return ids
}

/**
 * 会话释放（LRU 淘汰/进程退出）：拒绝其全部待批准项
 * @param {string} sessionId
 */
export function clearPendingForSession(sessionId) {
  autoAllow.delete(sessionId)
  for (const [id, p] of pending) {
    if (p.sessionId === sessionId) {
      pending.delete(id)
      try {
        auditRecord({ source: 'ai', actor: sessionId, cluster: p.cluster ?? '', verb: 'expired', target: p.toolName ?? '', summary: '会话释放（LRU/退出），未决审批作废' })
      } catch { /* 审计失败不拦收敛 */ }
      p.settle(false)
    }
  }
}

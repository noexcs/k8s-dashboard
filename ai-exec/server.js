// @ts-check
/**
 * K8S Dashboard AI 执行层（ai-exec）入口。
 *
 * 只监听 127.0.0.1:4470；唯一入口是 headlamp-server 的 /ai/* 反代（Go 侧 SSE 透传）。
 *
 * HTTP 契约（流协议映射表见 lib/adapter.js 头部）：
 * - POST /chat           → SSE（UIMessageStream 协议，帧 `data: <UIMessageChunk json>\n\n`，
 *                         结束 `data: [DONE]\n\n`；首帧 start 的 messageMetadata 带 sessionId）
 *                         两种 body 形态：
 *                         (a) 普通 prompt：{ sessionId?, cluster, message, model?, permission? }
 *                         (b) 审批续流（AI SDK 原生审批，请求级续流）：
 *                             { sessionId, messageId, cluster, approvals: [{ toolCallId, approved }] }
 *                             ——resolve 挂起的确认门，续流同一 run（见 handleApprovalContinuation）
 *                         permission: readonly|confirm|full，缺省 confirm（写操作先批准）；
 *                         confirm 模式下写工具执行前发 tool-approval-request chunk 并提前收尾本流，
 *                         run 保持 parked 等审批续流
 * - GET  /sessions       ?cluster= 过滤 → { id, title, cluster, updatedAt }[]（title=首条用户消息截断）
 * - GET  /sessions/:id   → UIMessage[]（跨设备恢复）
 * - POST /sessions/:id/abort → { aborted: boolean }
 * - GET  /models         → { id, name }[]
 *
 * 错误约定：SSE 内 error part（UI 友好文案）；HTTP 4xx 仅协议级错误（参数缺失/会话不存在/模型不可用）。
 * 并发约定：同一 session 正在 run 时，新 prompt 按 pi followUp 语义排队（observer 流转发）。
 */
import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { UIMessageStreamAdapter } from './lib/adapter.js'
import { config } from './lib/config.js'
import { listModels, modelRuntime, providerSpecs, refreshLlmRuntime, resolveModel, runtimeBaseUrl } from './lib/model.js'
import { SessionRegistry, readMeta, boundCluster } from './lib/sessions.js'
import { toUIMessages } from './lib/ui-message.js'
import { PERMISSION_MODES, decideApproval, pendingToolCallIds, pendingItems, allowToolForSession, autoAllowedTools, clearAutoAllowForSession, noteApprovalOwner, approvalOwnerOf } from './lib/permissions.js'
import { record as auditRecord, list as auditList } from './lib/audit.js'
import { notify, lastNotify } from './lib/notify.js'
import { activeLlm, ALLOW, effective, normalizeModelEntry, PROVIDER_APIS, readOverrides, writeOverrides } from './lib/overrides.js'
import { save as handoverSave, get as handoverGet, listRecent as handoverListRecent, listAll as handoverListAll, markAcked as handoverMarkAcked } from './lib/handover.js'
import { listDaily } from './lib/daily.js'
import { record as dispRecord, listLatest as dispList } from './lib/disposition.js'
import { inspectCluster, listReports, CRIT_SECTIONS } from './lib/inspect.js'

const registry = new SessionRegistry()

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/

/** 日志前缀（entrypoint 合并两进程日志时区分用） */
/** @param {unknown[]} args */
function log(...args) {
  console.log(`[ai-exec] ${new Date().toISOString()}`, ...args)
}

// ---------- 小工具 ----------

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} body */
function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  })
  res.end(data)
}

/** 协议级错误 */
class HttpError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** 读 JSON body（上限 1MB） */
/** @param {import('node:http').IncomingMessage} req @returns {Promise<Record<string, unknown>>} */
async function readJsonBody(req) {
  /** @type {Buffer[]} */
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new HttpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) throw new HttpError(400, '缺少 JSON 请求体')
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象')
  }
  return parsed
}

/** 面向 UI 的错误文案（SSE error part 用） */
/** @param {unknown} e @returns {string} */
function friendlyError(e) {
  // F16-P2:route 级 HttpError 最先透传原文——交接 409/参数 400/404 是 LLM 无关
  // 功能,旧判序在网关未配窗口把「该班已由 bob 接下」改写为「AI 未配置」,
  // 首配期恰是排障高峰,谎报病因误导方向
  if (e instanceof HttpError) return e.message
  const llm = activeLlm()
  if (!llm.baseUrl) return 'AI 未配置：请在「设置 → AI 服务」添加模型 Provider，或注入环境变量 LLM_GATEWAY_BASE'
  const msg = e instanceof Error ? e.message : String(e)
  if (/api key|authentication|auth/i.test(msg)) return `LLM 凭据未配置或失效（${llm.label}）：${msg}`
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timeout/i.test(msg)) {
    return `LLM 网关（${llm.label} ${llm.baseUrl}）暂不可达，请检查网络后重试。`
  }
  return `AI 请求失败：${msg}`
}

/** 会话不存在（registry 抛出的自定义错误） */
/** @param {unknown} e @returns {boolean} */
function isNotFound(e) {
  return typeof e === 'object' && e !== null && 'code' in e && e.code === 'NOT_FOUND'
}

// ---------- 端点 ----------

/** 页面行消毒：压成单行、限长（客户端可控输入，仅进 prompt 文本） */
/** @param {string} raw @returns {string} */
function pageSanitize(raw) {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 400)
}

/** POST /chat → SSE（UIMessageStream） */
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleChat(req, res) {
  const body = await readJsonBody(req)
  const cluster = typeof body.cluster === 'string' ? body.cluster.trim() : ''
  const message = typeof body.message === 'string' ? body.message : ''
  const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : null
  const modelId = typeof body.model === 'string' && body.model ? body.model : undefined
  const permission = typeof body.permission === 'string' && body.permission ? body.permission : null
  // 页面感知：前端随每轮附当前页面语义行（[当前页面] …；地址 …），
  // 拼进用户消息首行 → 入会话历史，AI 按轮知道用户浏览位置（审批续流不带）
  const page = typeof body.page === 'string' ? pageSanitize(body.page) : ''
  const promptText = page && message.trim() ? `${page}\n${message}` : message
  /** 审批续流：前端 addToolApprovalResponse 自动重发时携带（非新一轮 prompt） */
  const approvals = Array.isArray(body.approvals)
    ? body.approvals
        .filter(
          (a) =>
            a &&
            typeof a === 'object' &&
            typeof a.toolCallId === 'string' &&
            typeof a.approved === 'boolean',
        )
        .map((a) => ({ toolCallId: a.toolCallId, approved: a.approved, ...(typeof a.note === 'string' ? { note: a.note } : {}) }))
    : []
  const messageId = typeof body.messageId === 'string' && body.messageId ? body.messageId : null
  // F34-P2:本条 assistant 消息的真实 id=start 帧 messageId(ai@7.0.181 实测客户端
  // 消息 id 随 start 帧)。新 prompt 请求不带 messageId,此前 begin 现铸 randomUUID、
  // 归属账本记 null 早退——首张审批卡永不进账本,跨消息闸对最常见卡类 fail-open。
  // 预铸一次,begin/发卡记账/续流目标三处共用同一值
  const turnMessageId = messageId ?? randomUUID()

  if (!cluster) throw new HttpError(400, '缺少 cluster')
  if (approvals.length > 0) {
    if (!sessionId) throw new HttpError(400, '审批请求缺少 sessionId')
  } else if (!message.trim()) {
    throw new HttpError(400, '缺少 message')
  }
  if (sessionId && !SESSION_ID_RE.test(sessionId)) throw new HttpError(400, 'sessionId 格式非法')
  if (permission && !PERMISSION_MODES.includes(permission)) {
    throw new HttpError(400, 'permission 必须是 readonly|confirm|full')
  }
  if (modelId) {
    try {
      await resolveModel(modelId)
    } catch (e) {
      throw new HttpError(400, friendlyError(e))
    }
  }

  /** @type {import('./lib/sessions.js').SessionRecord} */
  let rec
  // 审批续流不是新 prompt：不得改写会话绑定集群/模型——acquire 会无条件改绑
  // clusterRef 并 writeMeta（sessions.js），R1 版把检查放在 acquire 之后读到的是
  // 本次请求携带的 cluster，403 恒不可达（R2 P0-2）。必须在 acquire 前读 bound，
  // 并用 bound 覆盖续流的 acquire 入参（合法用户挂起期间切 UI 集群再批准，同样
  // 静默写错集群——不止攻击者）。
  const isApprovalContinuation = approvals.length > 0
  // F41-2:盘 bound=undefined 先回落 registry 内存权威绑定（瞬时读故障≠元数据损坏，
  // 常驻会话不再被谎报损坏 403 且永无自愈机会）；内存也没有才 fail-closed
  const bound = sessionId ? boundCluster(sessionId, registry) : null
  // F40-P2:undefined=meta 存在但读不到/坏档（半截 JSON 等）。旧判据 `bound && bound !== cluster`
  // 把坏档当「无绑定」整条短路——带 sessionId 换集群静默改绑，挂起审批卡批的是旧集群
  // 语境、写打新集群、审计记新集群，原卡还从此 403 无法裁决。闸 fail-closed：
  // 确认不了绑定就不许复用会话（新会话无 meta=null 不受影响）
  if (bound === undefined) {
    throw new HttpError(403, '会话绑定状态不可读（侧车元数据损坏），已拒绝复用该会话，请新起对话')
  }
  if (isApprovalContinuation && bound && cluster && bound !== cluster) {
    throw new HttpError(403, '审批续流的集群与会话创建集群不一致，已拒绝')
  }
  // 普通流同款对称门（低#4，与上方审批流判据一致）：会话已绑集群 ≠ 请求集群直接 403。
  // 否则直连请求（非 UI）拿既有 sessionId 换 cluster 就能经 acquire 静默改绑会话集群，
  // 后续工具全部打到新集群。同样必须在 acquire 前判——acquire 改绑后检查恒不可达（R2 P0-2）。
  if (!isApprovalContinuation && bound && cluster && bound !== cluster) {
    throw new HttpError(403, '请求集群与会话创建集群不一致，已拒绝')
  }
  try {
    rec = await registry.acquire(
      sessionId,
      isApprovalContinuation && bound ? bound : cluster,
      // 续流不换模型：parked run 的执行语境不由续流请求改写
      isApprovalContinuation ? undefined : modelId,
    )
  } catch (e) {
    if (isNotFound(e)) throw new HttpError(404, friendlyError(e))
    throw new HttpError(500, friendlyError(e))
  }
  // 每轮请求前更新工具执行权限（缺省沿用会话当前值；新会话默认 confirm；
  // 续流冻结——防「续流时提 full 跳后续工具门」）。档位变化=用户收紧/重设授权，
  // 会话级同类自动放行一并作废（批准卡第三键的文案承诺）
  if (permission && !isApprovalContinuation) {
    if (rec.permRef.mode !== permission) clearAutoAllowForSession(rec.id)
    // 放松档位不得在 run 进行/挂卡期间生效（F3-P2）：permRef 是会话级共享对象，
    // 批准卡挂着时从输入框发新消息带 full → 当前 run 解冻后所有后续写工具读到 full
    // 直接放行，逐条批准被跳。收紧（readonly）随时生效；放松推迟到本 run 结束后下一条请求。
    const cur = rec.permRef.mode
    const isRelax = permission === 'full' || (permission === 'confirm' && cur === 'readonly')
    if (!(rec.session.isStreaming && isRelax)) {
      rec.permRef.mode = /** @type {'readonly' | 'confirm' | 'full'} */ (permission)
    }
  }

  // 冷加载（_build 最慢数百 ms）期间客户端已走（F2-P3）：'close' 不重放，writeHead 之后
  // 才注册的监听器对早到的断连永不触发——不起 run，否则无消费者跑完整轮、写工具照执行
  if (res.destroyed) {
    // F7-P3:acquire 已经完成才发现在途期客户已走——零消息会话顺手回收,
    // 否则盘上幽灵行（records+metaDir）永不消失;有消息（续流/恢复）不动
    try {
      if ((rec.session.messages?.length ?? 0) === 0) registry.drop(rec.id)
    } catch { /* 回收失败只留幽灵行,不炸请求 */ }
    return
  }
  // SSE 响应头（Go 反代侧逐帧 flush，这里 Node 端 res.write 即发出）
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')

  const write = /** @param {Record<string, unknown>} chunk */ (chunk) => {
    // F30-P2:发卡即记归属（toolCallId→本请求的 assistant messageId）——审批续流
    // 回写 tool-output-denied 前据此判陈卡是否属于目标消息，别消息的卡不回写
    //（SDK getToolInvocation 对陌生 id 直接 throw，会把同批活卡一起掐死）
    if (chunk.type === 'tool-approval-request') noteApprovalOwner(String(chunk.approvalId ?? chunk.toolCallId ?? ''), turnMessageId)
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }

  const reqId = randomUUID()
  let ended = false
  const finishResponse = () => {
    if (ended) return
    ended = true
    res.write('data: [DONE]\n\n')
    res.end()
  }

  // 审批续流（AI SDK 原生审批 = 请求级续流）：不是新 prompt，resolve 挂起的确认门，
  // 订阅同一 run 的后续事件续流（见 handleApprovalContinuation）
  if (isApprovalContinuation) {
    return await handleApprovalContinuation(res, write, finishResponse, rec, approvals, messageId, turnMessageId)
  }

  // pi 统一处理并发语义（spec：同 session 并发 prompt 排队 followUp）：
  // 会话正在 run 时 prompt() 按 streamingBehavior:'followUp' 入队，否则直接开新 run。
  // preflightResult 回调告诉我们本请求扮演的角色：
  //   'started' → 本次 run 的归属方（随后事件即本 run 的事件，adapter 转为转发）
  //   'queued'  → 排队请求（observer：等本条消息投递后才转发）
  //   'handled' → 被扩展 input 钩子消费
  // 'started' 严格早于本 run 第一个事件（_startRun 先调 onStarted 再 agent.prompt），无竞态。
  const adapter = new UIMessageStreamAdapter({
    write,
    sessionId: rec.id,
    waitForUserText: promptText, // 先按 observer 待命；确认是 run 归属方后 activate()
  })

  adapter.onFinished = () => {
    // 关键：必须在当前事件分发结束后再退订。pi 的 _emit 用 for...of 遍历监听器数组，
    // 若某监听器在回调内退订（splice），其后所有监听器下标前移、迭代器会跳过下一个——
    // 正在收尾的流会把同时投递给其它订阅者的 user message_end 从别人那里"偷走"，
    // 导致排队请求的 adapter 永远收不到激活事件。
    queueMicrotask(unsubscribe)
    // 排队方从未激活而流被 agent_settled 收尾（归属方 abort 连累）：消息既没落盘
    // 也留在 pi 队列，会在未来任意 run 末尾复活执行（F4-P2，F3-P2 断连路径的补集）
    if (myPromptQueued && rec.session.pendingMessageCount === 1) {
      try { rec.session.clearQueue() } catch { /* 队列状态竞态 */ }
    }
    myPromptQueued = false
    if (rec.owner === reqId) rec.owner = null
    if (rec.sseRef.write === write) {
      rec.sseRef.write = null
      rec.sseRef.onPause = null
    }
    finishResponse()
  }

  adapter.begin(turnMessageId) // F34-P2:与归属账本同一 id(旧 randomUUID 令首卡记账与真实消息 id 永不相交)
  // 注意：订阅要活到 adapter 收尾（onFinished）——排队请求（queued）的 prompt() 在入队后立即返回，
  // 本条消息的投递（user message_end）与后续 run 事件都在那之后才到，提前退订会永远收不到。
  const unsubscribe = rec.session.subscribe((ev) => adapter.onEvent(ev))

  // 客户端断开（Go 反代透传 abort）：仅 run 归属方触发中止，排队请求不断别人的 run
  res.on('close', () => {
    if (ended) return
    unsubscribe()
    // 排队未激活的请求断连＝撤回（F3-P2）：pi 的 abort 不清队列（其交互模式自己调
    // clearQueue），断连者排着的消息会在之后的 run 末尾被投递执行——来路不明的写操作
    // +webhook 告警，且投递瞬间按「被排队消息接管」掐掉当时在播的流。
    // pendingMessageCount===1 时队列里唯一一条必是本人这条（多条时不清，别删别人的）。
    if (myPromptQueued && rec.session.pendingMessageCount === 1) {
      try { rec.session.clearQueue() } catch { /* 队列状态竞态：清不掉不炸断连清理 */ }
    }
    if (rec.owner === reqId) {
      // 归属方断连：同步清 owner/sseRef——onActivate 守卫判据要求陈旧 owner 不留（否则挡后续合法接管），
      // 不能等 onFinished 异步收尾；abort 让 run 走 _finish 路径而非僵尸续跑
      rec.owner = null
      if (rec.sseRef.write === write) {
        rec.sseRef.write = null
        rec.sseRef.onPause = null
      }
      if (rec.session.isStreaming) void rec.session.abort().catch(() => {})
    }
  })

  let phase = null
  let promptError = null
  // 本请求的 prompt 是否还排在 pi 队列里未激活（断连撤回判据用，F3-P2）
  let myPromptQueued = false
  // run 归属交接（两条激活路径共用）：'started' 经 activate()、排队 run 经 observer 门自激活。
  // 本请求成为 run 归属方：工具执行中的权限通知（写确认帧）走本流；
  // 确认门挂起时经 onPause 提前收尾本流（run 保持 parked，等审批续流）。
  // 此前 owner 在 prompt() 前预写、queued 分支又抹成 null——把前一 run（A）的归属清掉，
  // A 断连不再中止僵尸 run；排队 run 激活后也无人设 sseRef，批准卡丢帧 10 分钟自动拒。
  // 守卫（Q2）：observer 门按文本相等匹配，同一 run 在飞时两条完全相同文本的消息入队
  // （双击/重放，pi 队列零去重），后到者的门会在同批广播里匹配成功——不得抢走已接管 run
  // 的归属（否则审批帧错挂后到者、后到者断连 abort 会杀前一 run 在播的流）。
  // 合法 handoff 中前一归属方收尾在同一广播迭代内先执行（其订阅在先），接管时 owner 已 null，
  // 故「owner 非 null 且非自己」才拒；陈旧 owner 的唯一源（owner 断连）由 close 同步清补齐。
  adapter.onActivate = () => {
    // 激活即本条消息已投递（observer 门只认自己的 user message_end）——撤回窗口结束。
    // 必须早于归属拒绝 return（F7-P3）:同文本双请求中被拒的一度消息照常被前一 run
    // 消化,标志停 true 会在其断连时冒充 pendingMessageCount===1 误 clearQueue 删别人
    myPromptQueued = false
    // F26-P3(latent):死流守卫——res 已 end 还绑 sseRef.write，此后审批帧全部
    // 写向死流（write 抛 ERR_STREAM_WRITE_AFTER_END）且永不清理。
    // F35-P2:断连实测形态是 destroyed=true 而 writableEnded=false(Node 语义),
    // 且向 destroyed res 写返回 false 不抛——只判 writableEnded 则守卫整类不命中:
    // _prepareRun(含 compaction 摘要,秒级)窗口内断连→close 撤回判据双假→
    // onActivate 绑死流→本轮卡任何标签页都不出现,10 分钟后账面「无人裁决」
    if (res.writableEnded || res.destroyed) return
    if (rec.owner !== null && rec.owner !== reqId) return
    rec.owner = reqId
    rec.sseRef.write = write
    rec.sseRef.onPause = () => adapter.finishEarly()
  }
  try {
    await rec.session.prompt(promptText, {
      expandPromptTemplates: false,
      streamingBehavior: 'followUp',
      preflightResult: (p) => {
        phase = p
        if (p === 'queued') myPromptQueued = true
        if (p === 'started') adapter.activate()
      },
    })
  } catch (e) {
    promptError = e
  }

  // prompt() 在 preflight 前 reject（phase 仍 null）时必须落下面的 fail 分支，否则 SSE 永挂无错误帧
  if ((phase === 'queued' || phase === null) && !promptError) {
    // queued：流继续，adapter 在本条消息投递后转发、agent_settled 收尾（onFinished 关流）。
    // null：agent_settled 广播窗口内被 pi 延迟执行（_deferredSettledActions），
    //       run 稍后照常开始，observer 门会在 user 消息投递时激活。
    // F7-P3:null 同 queued 皆可撤回——断连时 close 若判 owner!==reqId 且标志 false,
    // 延迟 run 会对着死流跑完整轮;置 true 后断连走 clearQueue 撤回（count===1 护栏不变）
    if (phase === null) myPromptQueued = true
    return
  }

  if (phase === 'handled') {
    adapter.fail('消息被扩展处理，未生成回复')
  } else if (promptError && !adapter.finished) {
    adapter.fail(friendlyError(promptError))
  } else if (!adapter.finished) {
    adapter.fail('回复生成失败（未知原因）')
  }
  finishResponse()
}

/**
 * POST /chat 审批续流（body.approvals[]）：AI SDK 原生审批的续流端。
 * 不是新一轮 prompt：前端 addToolApprovalResponse 更新 part 状态后自动重发 /chat，
 * 本请求 resolve 挂起的确认门，把同一 run 的后续事件（工具结果 + 模型继续回复）
 * 按同一 UIMessageStream 协议流回。start 帧复用前端 assistant messageId，
 * 客户端把续流合并进同一条消息（不产生新气泡）。
 * 并发语义 = observer：本请求退订/断开不中止 run（结果已落 session JSONL 可恢复）。
 */
/**
 * F30-P2:陈卡归属判定——只给归属本请求目标消息的卡回写终态帧。
 * 归属未知（账本溢出/服务重启）或目标消息未知（messageId 缺省）按同消息放行：
 * 主路径「点自己消息里的卡」必须保通（F28/F29 修复语义）。
 * F33-P2:账本值为集合——发卡流 id 与刷新还原行 id(uimsg-N)都是合法归属,任一命中即同消息。
 * @param {string} toolCallId @param {string | null} messageId
 */
function sameTurnApproval(toolCallId, messageId) {
  if (messageId == null) return true
  const owners = approvalOwnerOf(toolCallId)
  return owners === undefined || owners.has(messageId)
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {(chunk: Record<string, unknown>) => void} write
 * @param {() => void} finishResponse
 * @param {import('./lib/sessions.js').SessionRecord} rec
 * @param {Array<{ toolCallId: string; approved: boolean; note?: string }>} approvals
 * @param {string | null} messageId 请求原值的 assistant 消息 id——**归属判定专用**：
 *   null=「目标消息未知→放行」契约(F30/F33 设计)。F35-P2:83fb842 曾把预铸 id 传进来,
 *   「缺省」被静默翻成「判跨消息」——settleQueue 冲队列的续流不带 messageId(ai@7.0.181
 *   实测),门永不开还谎报「此前已裁决」,卡冻结直到 TTL(HEAD↔83fb842^ 对照实跑)
 * @param {string} turnMessageId 本流 start 帧 id——合并目标/记账用(与客户端消息 id 同值)
 * @returns {Promise<void>}
 */
async function handleApprovalContinuation(res, write, finishResponse, rec, approvals, messageId, turnMessageId) {
  const existing = /** @type {Record<string, { toolName: string }>} */ ({})
  const suppressed = new Set()
  // F34-P3:跨消息卡单独记账——归属闸此前只拦帧回写不拦裁决,伪造/错位批次
  // (E2E 实证 message id 不在该卡归属集合的续流)能把**别条消息**挂起的写门
  // 就地放行:后端 PATCH 真实发生、tool-approval-response 漏进错误消息、
  // 真结果帧又被 suppress 吞光。suppressed 不可复用(它还含同消息拒绝卡)
  const crossTurn = new Set()
  for (const a of approvals) {
    // F32-P2:跨消息陈卡一律不登记——登记(_toolParts)会让 _closeOpenTools 收尾给它
    // 补 tool-output-error,原样绕过下方 sameTurnApproval 闸,SDK getToolInvocation
    // 照样 throw、整条续流挂(实跑帧序 start→tool-output-error→error→finish)。
    // 登记为 suppress:既不发 output,收尾也不补 error
    if (!sameTurnApproval(a.toolCallId, messageId)) {
      crossTurn.add(a.toolCallId)
      suppressed.add(a.toolCallId)
      continue
    }
    // 客户端 part 在前一条流里已流过 input 序列：续流只补 output，不重发 input
    existing[a.toolCallId] = { toolName: '' }
    if (!a.approved) suppressed.add(a.toolCallId) // 被拒绝：part 停 output-denied，isError 结果只给模型
  }

  const adapter = new UIMessageStreamAdapter({
    write,
    sessionId: rec.id,
    existingTools: existing,
    suppressOutputs: suppressed,
  })
  adapter.begin(turnMessageId) // F35-P2:合并目标=start 帧 id;归属判定用 messageId(请求原值)

  // 订阅必须先于放行门：门 resolve 后工具立即执行，tool_execution_end 不能丢
  const unsubscribe = rec.session.subscribe((ev) => adapter.onEvent(ev))
  // 本续流成为"活跃流"：同一 run 里下一个写工具门（sequential，至多再挂一个）
  // 的 approval-request 帧写本流，onPause 提前收尾本流等下一次审批。
  // 只在通道空闲时接管（F1-P2，与 handleChat 的 onActivate 守卫同判据）：多标签页各还原
  // 同一张批准卡时，在已裁决页重按旧卡会开一条续流——无条件抢占会把审批通道从真正盯流
  // 的页面劫走（后续 approval 帧写进旧卡页并 onPause 收尾，真流等不到卡 10 分钟自动拒）。
  // 通道被占则本续流只转发既有 run 事件，不夺审批位。
  if (!rec.sseRef.write) {
    rec.sseRef.write = write
    rec.sseRef.onPause = () => adapter.finishEarly()
  }
  adapter.onFinished = () => {
    // 与 handleChat 同：当前事件分发结束后再退订（pi _emit 的遍历 splice 问题）
    queueMicrotask(unsubscribe)
    if (rec.sseRef.write === write) {
      rec.sseRef.write = null
      rec.sseRef.onPause = null
    }
    finishResponse()
  }

  if (!rec.session.isStreaming) {
    // run 已不存在（超时回收/已中止）：没有可续流的事件源
    // F29-P2:兄弟分支同害——超时自动拒后点击/「停止」后点旧卡/双点后到者全落
    // 此处(卡面自书 10min 自动拒=产品自设动线),只 fail 不回帧则 part 永冻
    // approval-responded、transport 从全部消息重组 approvals,此后新消息按陈旧
    // 续流路由、用户文本整体丢弃,刷新前不可用(真 server+桩网关实跑帧序
    // start→error→finish 无终态帧)。c9835c9 只修了 parked 分支,早退前先补帧
    // F30-P2:跨消息的陈卡跳过——它的 part 不在本请求目标消息里，回帧必 throw
    for (const a of approvals) {
      if (!sameTurnApproval(a.toolCallId, messageId)) continue
      write({ type: 'tool-output-denied', toolCallId: a.toolCallId })
      adapter.markToolSettled(a.toolCallId) // F33-P2:收尾不覆写刻意终态
    }
    adapter.fail('会话已停止，无法继续执行')
    return
  }

  let anyDecided = false
  for (const a of approvals) {
    // F34-P3:跨消息卡连门都不开——它归属别条消息,本续流无权替那边裁决
    // (放行=真实写执行+状态帧全线错位);留给归属页或 GET 重置
    if (crossTurn.has(a.toolCallId)) continue
    // 先放行门（false = 门已裁决/已超时/归属不符：忽略，run 已自行推进）——
    // 审计与回帧都必须以放行结果为准（F2-P3）：旧卡重复点「拒绝」或自动拒后再按，
    // decideApproval 已返回 false 却先写了 deny 账，账面出现没发生过的「人拒绝了」
    // toolName 反查必须在裁决前（F4-P2）：decideApproval 内 settle 已 pending.delete，
    // 裁决后再 find 恒 undefined，deny 账的「对象」列永远退化成 toolCallId 前 8 位
    const metaItem = pendingItems().find((it) => it.toolCallId === a.toolCallId)
    const decided = decideApproval(a.toolCallId, a.approved, rec.id, typeof a.note === 'string' ? a.note.slice(0, 200) : undefined)
    if (!decided) {
      // F29-P3:不可裁决的陈旧卡在循环内逐条补终态帧——终态帧只挂 !anyDecided 时,
      // 混合批 [陈旧卡,新卡] 里新卡裁决成 anyDecided=true,冻结卡永远无帧、
      // 每条新请求继续混批,瘫痪固化(实跑: bogus 卡全程无 denied)。
      // 代价同 F28-P2:他页已批准执行的卡本页显示「已拒绝」,比冻结瘫痪诚实。
      // F30-P2:仅限归属本请求目标消息的卡——别条消息的陈卡回写 tool-output-denied
      // 会让 SDK getToolInvocation throw,连同一批里真该裁决的活卡一起掐死;
      // 跨消息陈卡留给 GET /sessions/:id 重置(本页冻结到刷新,小于全聊天死亡)
      if (sameTurnApproval(a.toolCallId, messageId)) {
        write({ type: 'tool-output-denied', toolCallId: a.toolCallId })
        adapter.markToolSettled(a.toolCallId) // F33-P2:收尾不覆写刻意终态
      }
      continue
    }
    anyDecided = true
    if (!a.approved) {
      // 否决 AI 建议=值班决策：进审计（含理由），与「忽略一条巡检」同等待遇
      auditRecord({
        source: 'ai',
        actor: rec.id,
        cluster: rec.clusterRef?.value ?? '',
        verb: 'deny',
        target: metaItem?.toolName ?? a.toolCallId.slice(0, 8),
        ...(typeof a.note === 'string' && a.note ? { summary: a.note.slice(0, 200) } : {}),
      })
    }
    // 裁决同步帧：客户端本地已置 approval-responded，此帧对齐状态（幂等）
    write({ type: 'tool-approval-response', approvalId: a.toolCallId, approved: a.approved })
    if (!a.approved) {
      write({ type: 'tool-output-denied', toolCallId: a.toolCallId })
      adapter.markToolSettled(a.toolCallId) // F33-P2:收尾不覆写刻意终态
    }
  }
  // 一条都没放行＝整张卡是陈旧的（重复提交/超时后点击）：如实收尾（F3-P2）。
  // 继续挂着会以 observer 身份转发当前任意在飞 run——前端把另一轮的回答并进旧气泡，
  // 空闲时会话还平白多一个占审批位的死订阅。
  if (!anyDecided) {
    // F28-P2 的终态帧补写已下沉到裁决循环与 !isStreaming 早退（F29-P2/P3:
    // 兄弟分支与混合批两处覆盖缺口）,此处只管如实收尾
    adapter.fail('审批已失效或此前已裁决，本续流没有可接管的事件')
    return
  }

  // 客户端在续流中途断开：observer 语义，不中止 run
  res.on('close', () => {
    if (!adapter.finished) adapter.fail('连接已断开')
  })
}

/** GET /sessions?cluster= */
/** @param {URL} url @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleSessions(url, res) {
  const clusterFilter = url.searchParams.get('cluster')
  const infos = await SessionManager.list(config.workspaceDir, config.sessionDir)
  let rows = infos.map((info) => ({
    id: info.id,
    title: titleFromFirstMessage(info.firstMessage),
    cluster: readMeta(info.id) ?? null,
    updatedAt: info.modified.toISOString(),
  }))
  if (clusterFilter) rows = rows.filter((r) => r.cluster === clusterFilter)
  sendJson(res, 200, rows)
}

/** title：首条用户消息首个真实提问行。发送链路会拼多类注入行——服务端页面行 [当前页面]、
 *  资源上下文行、客户端 [当前时间] 时间锚（round-4 M2 实测标题=这行）、简单模式尾行
 *  [回答要求]、附件行——全部剥除后取第一行自然语言，截断 30 字符。
 *  ⚠ 前缀集与前端 web/src/features/ai/AiChat.tsx splitInjected + send() 拼装的注入行
 *  标记同步（strings.aictx.ts injectLine / strings.ai.ts simpleSuffix、attachment* 模板
 *  的前缀），改拼装格式两处都要改。 */
/** @param {string} firstMessage @returns {string} */
function titleFromFirstMessage(firstMessage) {
  const INJECTED_PREFIXES = [
    '[当前页面]',
    '[当前时间]',
    '[回答要求]',
    '[Answer style]',
    '参考上下文',
    'Reference context',
    '附件：',
    '附件:',
    'Attachment:',
  ]
  const line =
    (firstMessage || '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !INJECTED_PREFIXES.some((p) => l.startsWith(p))) ?? ''
  const text = line || '（无消息）'
  return text.length > 30 ? `${text.slice(0, 30)}…` : text
}

/** GET /sessions/:id → UIMessage[] */
/** @param {string} sessionId @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleSessionMessages(sessionId, res) {
  if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, 'sessionId 格式非法')
  const rec = registry.peek(sessionId)
  let messages
  if (rec) {
    messages = rec.session.messages
  } else {
    const path = SessionManager.findById(config.workspaceDir, sessionId, config.sessionDir)
    if (!path) throw new HttpError(404, '会话不存在')
    const sm = SessionManager.open(path, config.sessionDir, config.workspaceDir)
    messages = sm.buildSessionContext().messages
  }
  // 内存态会话：把挂起审批的 toolCall 还原为 approval-requested，刷新后审批卡可恢复。
  // 审批/执行中的 toolCall 只活在内存：进程重启、LRU 淘汰、10 分钟 TTL 后恢复出来的
  // 无结果调用必须显式标失效（否则前端按「执行中」渲染，用户无法分辨执行没执行）
  const staleUnresolved = !rec || !rec.session.isStreaming
  // 免询白名单随历史同路回灌（header 不改消息数组的响应形状）：刷新/深链进裁决现场后
  // 「AI 正拿着免死金牌静默写」必须还能在 UI 上看见
  res.setHeader('x-auto-allow', encodeURIComponent((rec ? autoAllowedTools(sessionId) : []).join(',')))
  // F33-P2:刷新后客户端以重编行 id(uimsg-N)续流,而账本记的是发卡流 id——
  // 挂起卡还原给谁看,谁就有权裁决:把本次还原行的挂起卡归属**追加**进账本
  // (旧标签页的流 id 同时保留,多页并存不误 suppress;真跨消息陈卡不受影响)
  const rows = toUIMessages(messages, rec ? pendingToolCallIds(sessionId) : new Set(), staleUnresolved)
  if (rec) {
    const pend = pendingToolCallIds(sessionId)
    for (const row of rows) {
      if (row.role !== 'assistant') continue
      for (const p of row.parts ?? []) {
        if (p.toolCallId && pend.has(p.toolCallId)) noteApprovalOwner(p.toolCallId, row.id)
      }
    }
  }
  sendJson(res, 200, rows)
}

/**
 * POST /autoallow { sessionId, toolName }：批准卡第三键「批准且本会话不再询问
 * 该工具」（permissions.allowToolForSession）。仅登记到存活的会话（peek），
 * 防无效会话把清单撑大；readonly 档拒绝与 secrets smart 门不受影响。
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 */
async function handleAutoAllow(req, res) {
  const body = await readJsonBody(req)
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const toolName = typeof body.toolName === 'string' ? body.toolName : ''
  if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, 'sessionId 格式非法')
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(toolName)) throw new HttpError(400, 'toolName 格式非法')
  if (!registry.peek(sessionId)) throw new HttpError(404, '会话不存在或已释放')
  allowToolForSession(sessionId, toolName)
  // 「批准且本会话免询」= 一次性授予后续同类写的权限，必须进账：
  // 否则白名单工具的写以 confirm 档面貌混在逐条批准的条目里，事后无从区分人批过 vs AI 自动写到底
  try {
    // F23-P3:UI 上报字段同 handleAudit 纪律截 500——原样入账让 1MB body
    // 直接进 audit.jsonl,两条即把更早的写操作账挤出 2MB 轮换窗口
    const cluster = typeof body.cluster === 'string' ? body.cluster.slice(0, 500) : ''
    auditRecord({ source: 'ui', actor: sessionId, cluster, verb: 'auto_allow', target: toolName, summary: '本会话免询授权（此后同名工具直接执行）' })
  } catch { /* 审计失败不拦授权 */ }
  sendJson(res, 200, { ok: true, autoAllowed: autoAllowedTools(sessionId) })
}

/**
 * 服务端自产审计 verb（F18-P2）：这些凭证行只能由本进程写入，
 * POST /audit 一律拒收。新增服务端自产 verb 时必须同步登记。
 * handover/handover_ack=交接凭证，config=设置变更，auto_allow=免询授权，
 * deny/expired=审批裁决，acked/ignored/unack=异常处置。
 */
const SERVER_ONLY_VERBS = new Set(['handover', 'handover_ack', 'config', 'auto_allow', 'deny', 'expired', 'acked', 'ignored', 'unack'])

/**
 * POST /audit：UI 写操作上报（client.ts put/post/patch/delete 成功后 fire-and-forget）。
 * AI 工具侧留痕在 tools.js 执行点直写同一 JSONL，两路在此汇合。
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 */
async function handleAudit(req, res) {
  const body = await readJsonBody(req)
  /** @type {Record<string, string>} */
  const entry = {}
  for (const k of ['cluster', 'verb', 'target', 'actor', 'kind', 'ns', 'name', 'summary']) {
    if (typeof body[k] === 'string') entry[k] = body[k].slice(0, 500)
  }
  if (!entry.verb) throw new HttpError(400, 'verb 必填')
  // F18-P2:UI 上报通道拉黑服务端自产 verb——handover_ack 是接班凭证的回填来源
  // (本文件启动回填按 verb+target 查账),任何客户端 POST 同名 verb 即可伪造
  // 「已被 X 接班」:UI 层确认按钮消失,重启回填后真接班 409 永久锁死、无自愈。
  // UI 真实 verb 集=put/create/delete/patch/scale/evict/helm-*/autoAllow 展示名,
  // 与下表无交集;工具留痕走 source:'ai' 直写不经本通道,同样不受影响。
  if (SERVER_ONLY_VERBS.has(entry.verb)) throw new HttpError(400, `verb=${entry.verb} 由服务端专用通道写入，UI 不得上报`)
  auditRecord({ source: 'ui', ...entry })
  sendJson(res, 200, { ok: true })
}

/**
 * per-cluster 进行中的巡检：多标签页连点不叠加全集群扫描（同一 promise 复用） */
const inspectInflight = new Map()

/** 用户打开过巡检的集群（后台定时扫描的对象；LRU 8 个封顶，从不主动扫没人看的集群） */
const recentClusters = new Map()
/** @param {string} cluster */
function touchRecentCluster(cluster) {
  // F7-P3:?cluster= 是任意查询串,乱码名进 LRU 会把真集群挤出后台扫描。
  // F8-P3:白名单曾按 DNS label 收,严过 kubecontext 实际字符集（AKS 默认 context
  // 名是含 / 的整条 RESOURCE ID、自建常见 user@prod）——改为「线上安全字符」下限:
  // 非空、≤256、无控制字符/空白/%（拼 URL 与 LRU 键均安全）
  if (typeof cluster !== 'string' || cluster.length === 0 || cluster.length > 256 || /[\x00-\x20\x7f%]/.test(cluster)) return
  recentClusters.set(cluster, Date.now())
  if (recentClusters.size > 8) {
    const oldest = [...recentClusters.entries()].sort((a, b) => a[1] - b[1])[0]
    if (oldest) recentClusters.delete(oldest[0])
  }
}
// 重启/换 key 重建后 recentClusters 不再清零：盘上报告出现过的集群回填扫描名单（LRU 8 封顶，最近报告优先）
try {
  // F18-P3:不信任盘上行序——REPORT_CAP 轮换按集群分组重写(inspect.js perCluster),
  // 文件并非全局时间序,旧「[...listReports()].reverse()」会让"首次报告最晚"的
  // 集群占住 LRU 头部,报告最活跃的集群反而第一个被挤掉(重启后停摆扫描不再叫人)。
  // 直按 generatedAt 升序 touch:最旧先 touch=最先淘汰,最新报告集群活到最后。
  const backfill = listReports()
    .filter((r) => r?.cluster && typeof r.generatedAt === 'string')
    .sort((a, b) => String(a.generatedAt).localeCompare(String(b.generatedAt)))
  for (const r of backfill) touchRecentCluster(r.cluster)
} catch { /* 盘读失败不拖启动 */ }
// 巡检调度器 nextAt 的模块级只读出口（watchdog 块内赋值；曾挂 globalThis.__k8sScanSched——
// globalThis 无索引签名 tsc TS7017 三错，且跨块桥本无必要，直连类型化变量即可）
/** @type {() => {min:number,nextAt:number}|null} */
let getScanSched = () => null
// 旧交接档回填：ackedTs 上线前接过的班，从审计账找回凭证——否则深链页/Popover/409 闸门三处口径打架
try {
  for (const h of handoverListAll()) {
    if (h.ackedTs || !h.ackUnknown) continue
    const hit = auditList(1000, { verb: 'handover_ack', target: h.id })[0]
    if (hit) handoverMarkAcked(h.id, typeof hit.actor === 'string' ? hit.actor : '', typeof hit.ts === 'string' ? hit.ts : undefined)
  }
} catch { /* 回填失败不拖启动 */ }
{
  // 值班后台心跳：定时重扫近期巡检过的集群（inflight 去重复用，与手动触发同闸口）；unref 不拖住进程退出。
  // 常驻 60s 看门狗而非 setTimeout 自续链：自续链一旦因节奏改 0 终止，UI 再改回 30 也无代码能重新点燃
  // ——「UI 可改节奏」必须是可逆的；看门狗还让 nextScanAt 有唯一权威来源（首页「下一次约 HH:MM」）
  /** @type {{ min: number, nextAt: number } | null} */
  let scanSched = null
  const scanAll = () => {
      for (const c of recentClusters.keys()) {
      if (inspectInflight.has(c)) continue
      // 通知副作用必须另挂一条链（F4-P2）：曾把 .then(取 diff 通知).catch(()=>{}) 直接存进
      // inspectInflight——链尾值被吞成 undefined，用户手动巡检撞上在途后台扫描时
      // sendJson(res,200,undefined) 抛 ERR_INVALID_ARG_TYPE，必 502 且真实失败原因一起被抹平
      const base = inspectCluster(c, AbortSignal.timeout(90_000))
      base.then(
        ({ diff, report }) => {
          // 后台扫描发现节点/负载级新异常必须能叫回离屏的值班（webhook 未配则 no-op）
          // 叫人判据按段枚举（段名唯一真源=lib/inspect.js CRIT_SECTIONS，drift.test.js 闸失配）
          const crit = (diff?.added ?? []).filter(k => CRIT_SECTIONS.some(p => String(k).startsWith(`${p}/`)))
          if (crit.length > 0) {
            // F35-P3:落盘失败随告警点名——只读盘时 /reports 与面板分叉,值班按链接
            // 核对旧轮会得出「现场没这些异常」的错误结论
            const pe = /** @type {{ persistError?: string }} */ (report)?.persistError
            const peNote = pe ? `（注意：报告落盘失败，链接页可能仍是旧轮——${String(pe).slice(0, 80)}）` : ''
            // 深链直达首键行（?focus 机制早已存在，此前却只链到报告页让人眼对行）
            notify(`[K8S] ${c} 巡检新增 ${crit.length} 项严重异常：${crit.slice(0, 3).map(String).join('；')}${crit.length > 3 ? ' …' : ''}${peNote}`, effective('panelBaseUrl') ? `${effective('panelBaseUrl')}/c/${encodeURIComponent(c)}/inspect?view=latest&focus=${encodeURIComponent(String(crit[0]))}` : undefined)
          }
        },
        () => { /* 后台轮失败静默，与旧 .catch(()=>{}) 同口径；不得再挂回共享链 */ },
      )
      const run = base.finally(() => inspectInflight.delete(c))
      // finally 派生链是独立 Promise：base 拒绝时 run 同样拒绝，容器 node:22 默认
      // unhandled-rejections=throw，后台轮失败会整进程崩溃（F5-P1，F4 拆链引入的回归）。
      // 挂空 catch 只为封顶拒绝；await 方仍从 base 语义拿到拒绝（run 值不变）。
      run.catch(() => {})
      inspectInflight.set(c, run)
    }
  }
  setInterval(() => {
    const m = Number(effective('inspectIntervalMin'))
    if (!scanSched || scanSched.min !== m) {
      scanSched = m > 0 ? { min: m, nextAt: Date.now() + m * 60_000 } : null
    }
    if (m > 0 && scanSched && Date.now() >= scanSched.nextAt) {
      scanSched.nextAt = Date.now() + m * 60_000
      scanAll()
    }
  }, 60_000).unref()
  // 启动后第一轮不等整周期（与旧行为一致：env/UI 开着就尽快有首份 diff）
  {
    const boot = Number(effective('inspectIntervalMin'))
    if (boot > 0) {
      scanSched = { min: boot, nextAt: Date.now() + boot * 60_000 }
      setTimeout(scanAll, 5_000).unref()
    }
  }
  getScanSched = () => scanSched
}

/**
 * GET /inspect?cluster=x：全集群巡检报告（异常工作负载/Pod/节点/Warning Top/失败 Job/暂停 Cron）
 * + 与上次报告的 diff。规则口径复用 diagnose/首页已验证算法，不经 LLM。
 * @param {import('node:http').IncomingMessage & { signal?: AbortSignal }} req
 * @param {URL} url @param {import('node:http').ServerResponse} res
 */
async function handleInspect(req, url, res) {
  const cluster = url.searchParams.get('cluster') ?? 'default'
  touchRecentCluster(cluster)
  // 共享 run 的超时用独立信号（F2-P3）：曾挂在发起方请求级 ac 上——注释说不让 reload
  // 连坐，却堵不住同一个 ac 的 90s 定时器：扫描已跑 80s 时他人加入，10s 后全体 502
  try {
    if (!inspectInflight.has(cluster)) {
      const run = inspectCluster(cluster, AbortSignal.timeout(90_000)).finally(() => inspectInflight.delete(cluster))
      run.catch(() => {})
      inspectInflight.set(cluster, run)
    }
    const out = await inspectInflight.get(cluster)
    sendJson(res, 200, out)
  } catch (e) {
    sendJson(res, 502, { error: e instanceof Error ? e.message : String(e) })
  }
}

/** POST /sessions/:id/abort */
/** @param {string} sessionId @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleAbort(sessionId, res) {
  if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, 'sessionId 格式非法')
  const rec = registry.peek(sessionId)
  if (rec && rec.session.isStreaming) {
    await rec.session.abort()
    // 点「停止」＝撤回排队中的下一条（F3-P2）：abort 不清队列，停止后排着的旧消息
    // 会在下个 run 末尾复活执行
    if (rec.session.pendingMessageCount > 0) {
      try { rec.session.clearQueue() } catch { /* 同上 */ }
    }
    sendJson(res, 200, { aborted: true })
  } else {
    sendJson(res, 200, { aborted: false })
  }
}

/** GET /models */
/** @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleModels(res) {
  sendJson(res, 200, await listModels())
}

/** GET /status：设置页 AI 服务只读卡的数据源——网关不可达/模型为空时新人没有 UI 线索，
 * 不该被要求去命令行看日志 */
/** @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleStatus(res) {
  const llm = activeLlm()
  const base = { gateway: llm.baseUrl, gatewayLabel: llm.label, llmKeySet: !!llm.apiKey, notifyConfigured: !!effective('notifyWebhookUrl'), inspectIntervalMin: Number(effective('inspectIntervalMin')), notifyLast: lastNotify() }
  try {
    const models = await listModels()
    sendJson(res, 200, { ok: true, ...base, modelCount: models.length, models: models.slice(0, 20) })
  } catch (e) {
    sendJson(res, 200, { ok: false, ...base, error: e instanceof Error ? e.message : String(e) })
  }
}

/** POST /notify-test：设置页「发一条测试」——把人叫回来的生命线通道不能零可观测 */
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @returns {Promise<void>} */
async function handleNotifyTest(req, res) {
  if (!effective('notifyWebhookUrl')) {
    sendJson(res, 400, { ok: false, error: 'NOTIFY_WEBHOOK_URL 未配置' })
    return
  }
  // notify() 是 fire-and-forget，测试端点要真结果：直接同源探测一次
  try {
    const r = await fetch(String(effective('notifyWebhookUrl')), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '[K8S] 测试通知：通道配置正确' }),
      signal: AbortSignal.timeout(5000),
    })
    sendJson(res, 200, { ok: r.ok, status: r.status })
  } catch (e) {
    sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) })
  }
}

/** POST /handover：交班 MD 落盘 + 进审计（「交接发生过」从此有账）。@returns {Promise<void>} */
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
async function handleHandoverSave(req, res) {
  const body = await readJsonBody(req)
  const md = typeof body.md === 'string' ? body.md.slice(0, 200_000) : ''
  const cluster = typeof body.cluster === 'string' ? body.cluster.slice(0, 100) : ''
  if (md.length < 20) throw new HttpError(400, 'md 过短')
  const { id } = handoverSave({ cluster, md, ...(typeof body.window === 'string' ? { window: body.window.slice(0, 60) } : {}), ...(typeof body.actor === 'string' && body.actor ? { actor: body.actor.slice(0, 60) } : {}) })
  auditRecord({ source: 'ui', ...(typeof body.actor === 'string' && body.actor ? { actor: body.actor.slice(0, 60) } : {}), cluster, verb: 'handover', target: id, summary: typeof body.window === 'string' ? body.window.slice(0, 500) : undefined })
  // 交班的最后一公里：被叫醒 vs 人肉转发链接。通知基建已就位，交接是第四触发点
  notify(`[K8S] ${typeof body.actor === 'string' && body.actor ? body.actor : '有人'} 已交班 ${cluster}${typeof body.window === 'string' ? `（${body.window}）` : ''}`, effective('panelBaseUrl') ? `${effective('panelBaseUrl')}/c/${encodeURIComponent(cluster)}/handover/${id}` : undefined)
  sendJson(res, 200, { ok: true, id })
}

/** GET /handover?id=|?cluster=：交班文档读取（深链渲染）与最近列表 */
/** @param {URL} url @param {import('node:http').ServerResponse} res @returns {void} */
function handleHandoverRead(url, res) {
  const id = url.searchParams.get('id')
  if (id) {
    const doc = handoverGet(id.replace(/[^a-z0-9]/g, ''))
    if (!doc) throw new HttpError(404, '交班文档不存在')
    return sendJson(res, 200, doc)
  }
  const cluster = url.searchParams.get('cluster') ?? ''
  sendJson(res, 200, { items: handoverListRecent(cluster) })
}

/** POST /handover/ack：接班确认进账（交接握手闭环） */
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
async function handleHandoverAck(req, res) {
  const body = await readJsonBody(req)
  const id = typeof body.id === 'string' ? body.id.slice(0, 30) : ''
  const doc = handoverGet(id.replace(/[^a-z0-9]/g, ''))
  if (!doc) throw new HttpError(404, '交班文档不存在')
  // 服务端闸门：接班状态在文档本体上，第二人重按=409（旧档无字段则放行，靠前端审计兜底显示）
  if (doc.ackedTs) throw new HttpError(409, `该班已由 ${doc.ackedBy || '未署名'} 于 ${doc.ackedTs} 接下`)
  // 无署名也进账：「交接发生过」的凭证不能因没填值班名就静默消失（actor 允许为空）
  const ackActor = typeof body.actor === 'string' ? body.actor.slice(0, 60) : ''
  handoverMarkAcked(id.replace(/[^a-z0-9]/g, ''), ackActor)
  auditRecord({ source: 'ui', ...(ackActor ? { actor: ackActor } : {}), cluster: doc.cluster, verb: 'handover_ack', target: id, summary: `接班确认：交班 ${doc.ts}` })
  // 第五触发点：交班人发出后必然离屏（通知体系的存在前提），「有人接了」不回账=握手只握了一半
  notify(`[K8S] ${ackActor || '有人'} 已接班 ${doc.cluster}（交班 ${doc.ts}）`, effective('panelBaseUrl') ? `${effective('panelBaseUrl')}/c/${encodeURIComponent(doc.cluster)}/handover/${id}` : undefined)
  sendJson(res, 200, { ok: true })
}

// ---------- 路由与启动 ----------

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (!res.headersSent) {
      sendJson(res, e instanceof HttpError ? e.status : 500, { error: friendlyError(e) })
    } else {
      try {
        res.end()
      } catch {
        /* 已断开 */
      }
    }
  })
})

/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
async function route(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const p = url.pathname

  if (req.method === 'POST' && p === '/chat') return await handleChat(req, res)
  if (req.method === 'GET' && p === '/sessions') return await handleSessions(url, res)
  const sessMatch = p.match(/^\/sessions\/([^/]+)$/)
  const sessId = sessMatch ? sessMatch[1] : undefined
  if (req.method === 'GET' && sessId) return await handleSessionMessages(sessId, res)
  const abortMatch = p.match(/^\/sessions\/([^/]+)\/abort$/)
  const abortId = abortMatch ? abortMatch[1] : undefined
  if (req.method === 'POST' && abortId) return await handleAbort(abortId, res)
  if (req.method === 'GET' && p === '/models') return await handleModels(res)
  if (req.method === 'GET' && p === '/status') return await handleStatus(res)
  if (req.method === 'GET' && p === '/inspect/daily') {
    sendJson(res, 200, { items: listDaily(url.searchParams.get('cluster') ?? '') })
    return
  }
  if (req.method === 'POST' && p === '/notify-test') return await handleNotifyTest(req, res)
  if (req.method === 'POST' && p === '/handover') return await handleHandoverSave(req, res)
  if (req.method === 'POST' && p === '/handover/ack') return await handleHandoverAck(req, res)
  if (req.method === 'GET' && p === '/handover') return handleHandoverRead(url, res)
  if (req.method === 'POST' && p === '/autoallow') return await handleAutoAllow(req, res)
  if (req.method === 'GET' && p === '/audit') {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 200) || 200, 1000)
    return sendJson(res, 200, { items: auditList(limit, { cluster: url.searchParams.get('cluster') || undefined, since: url.searchParams.get('since') || undefined, target: url.searchParams.get('target') || undefined, verb: url.searchParams.get('verb') || undefined }) })
  }
  if (req.method === 'GET' && p === '/config') {
    // 生效值 + 来源标记：UI 要能区分「env 底座」与「UI 覆盖」，别让人改了 UI 被 env 盖回来还不知道
    const ov = readOverrides()
    const llm = activeLlm()
    // env 底座值一并返回：「UI 覆盖」章旁要能看清回到了哪里，否则唯一退路又是命令行
    sendJson(res, 200, {
      inspectIntervalMin: { value: Number(effective('inspectIntervalMin')), overridden: 'inspectIntervalMin' in ov, env: Number(config.inspectIntervalMin) },
      notifyWebhookUrl: { value: String(effective('notifyWebhookUrl')), overridden: 'notifyWebhookUrl' in ov, env: String(config.notifyWebhookUrl) },
      panelBaseUrl: { value: String(effective('panelBaseUrl')), overridden: 'panelBaseUrl' in ov, env: String(config.panelBaseUrl) },
      llmGatewayBase: { value: String(effective('llmGatewayBase')), overridden: 'llmGatewayBase' in ov, env: String(config.llmGatewayBase) },
      llmModel: { value: String(effective('llmModel')), overridden: 'llmModel' in ov, env: String(config.llmModel) },
      // 密钥明文永不下发浏览器：只回「是否已配置」与来源
      llmApiKey: { overridden: 'llmApiKey' in ov, configured: !!effective('llmApiKey'), envConfigured: !!config.llmApiKey },
      // 多 Provider 视图：密钥只回 hasKey（编辑表单留空=__KEEP__）；active=生效项
      llmProviders: {
        items: (Array.isArray(ov.llmProviders) ? ov.llmProviders : []).map((/** @type {any} */ x) => ({
          id: String(x.id), name: String(x.name), baseUrl: String(x.baseUrl),
          api: PROVIDER_APIS.has(String(x.api)) ? String(x.api) : 'openai-completions',
          models: (Array.isArray(x.models) ? x.models : []).map(normalizeModelEntry).filter((/** @type {any} */ m) => m.id), hasKey: !!String(x.apiKey ?? ''),
        })),
        activeId: llm.providerId ?? '',
        activeLabel: llm.label,
        envConfigured: !!config.llmGatewayBase,
        envBaseUrl: String(config.llmGatewayBase),
      },
    })
    return
  }
  if (req.method === 'POST' && p === '/config/test-llm') {
    // 连接测试：按 API 格式打各家模型目录端点。表单态带明文 key；
    // 已存 provider 传 {id} + apiKey=__KEEP__ 用盘上密钥测。
    // 模型条目尽量带上下文上限：OpenAI 标准 /models 不带此字段，但 vLLM 等实现普遍带
    // 私有扩展（max_model_len / context_length / max_position_embeddings），尽力解析，拿不到回落默认
    const body = await readJsonBody(req)
    const ov = readOverrides()
    const list = Array.isArray(ov.llmProviders) ? ov.llmProviders : []
    const stored = list.find((/** @type {any} */ x) => x && x.id === body.id)
    const baseUrl = String(body.baseUrl ?? stored?.baseUrl ?? '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(baseUrl)) return sendJson(res, 400, { ok: false, error: '网关须为 http(s) 地址' })
    const api = PROVIDER_APIS.has(String(body.api)) ? String(body.api) : 'openai-completions'
    const apiKey = body.apiKey === '__KEEP__' ? String(stored?.apiKey ?? '') : String(body.apiKey ?? '')
    const root = runtimeBaseUrl(baseUrl)
    const target = api === 'google-generative-ai' ? `${root}/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}` : `${root}/models`
    /** @type {Record<string, string>} */
    const headers =
      api === 'anthropic-messages' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-05-31' } :
      api === 'google-generative-ai' ? {} :
      apiKey ? { authorization: `Bearer ${apiKey}` } : {}
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 8000)
    try {
      const r = await fetch(target, { headers, signal: ctl.signal })
      if (!r.ok) return sendJson(res, 200, { ok: false, error: `HTTP ${r.status}（${new URL(target).host}）` })
      const j = await r.json().catch(() => ({}))
      /** @param {any[]} vs */
      const firstNum = (...vs) => {
        for (const v of vs) { const n = Number(v); if (Number.isFinite(n) && n >= 1024) return Math.floor(n) }
        return undefined
      }
      /** @type {any[]} */
      const rawModels = api === 'google-generative-ai'
        ? (Array.isArray(j?.models) ? j.models : []).map((/** @type {any} */ m) => ({ id: String(m?.name ?? '').split('/').pop(), contextWindow: firstNum(m?.inputTokenLimit) }))
        : (Array.isArray(j?.data) ? j.data : []).map((/** @type {any} */ m) => ({
            id: String(m?.id ?? ''),
            contextWindow: firstNum(m?.max_model_len, m?.context_length, m?.context_window, m?.max_position_embeddings, m?.max_input_tokens),
          }))
      const models = rawModels
        .filter((/** @type {any} */ m) => m.id)
        .slice(0, 50)
        .map((/** @type {any} */ m) => ({ id: String(m.id), ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}) }))
      sendJson(res, 200, { ok: true, models, via: target.includes('host.docker.internal') ? 'host.docker.internal' : 'direct' })
    } catch (e) {
      const msg = e instanceof Error && e.name === 'AbortError' ? '8s 超时' : e instanceof Error ? e.message.slice(0, 120) : String(e)
      sendJson(res, 200, { ok: false, error: `${msg}（${new URL(target).host}）` })
    } finally {
      clearTimeout(timer)
    }
    return
  }
  if (req.method === 'PUT' && p === '/config') {
    const body = await readJsonBody(req)
    // actor 是审计署名不是配置键：混在 body 里会被白名单整体拒绝（带署名保存全 400）
    const { actor, ...patch } = body
    // 旧值在写前取：配置改动是全产品此前唯一绕账的变更通道，「谁改了节奏/通知指到哪」必须答得出
    const before = { ...readOverrides() }
    const r = writeOverrides(patch)
    let runtimeRebuildError
    if (r.ok) {
      const after = readOverrides()
      const fmt = (/** @type {string} */ k, /** @type {any} */ v) => {
        if (v === undefined) return 'env'
        if (k === 'llmApiKey') return v ? '已设置' : '(空)'
        if (k === 'llmProviders') {
          // 列表整体记一行摘要：名称+网关 host（key 永不上账）
          if (!Array.isArray(v)) return '(非法)'
          if (!v.length) return '(空=回 env)'
          return v.map((/** @type {any} */ x) => {
            let host = String(x?.baseUrl ?? '')
            try { host = new URL(String(x?.baseUrl)).host } catch { /* 保留原串截断 */ }
            return `${x?.name}@${String(host).slice(0, 40)}`
          }).join(', ')
        }
        if (k === 'notifyWebhookUrl' || k === 'panelBaseUrl') {
          // webhook URL 含 token：账上只记 host，不留全文
          try { return v ? new URL(String(v)).host : '(空)' } catch { return '(非法)' }
        }
        // F24-P3:自由串一律截 500（auto_allow/handover 同纪律）——llmGatewayBase
        // 等无上限键 2 条 PUT 即清空 2MB 轮换窗口内全部写账
        return String(v).slice(0, 500)
      }
      for (const k of Object.keys(patch)) {
        // 键清单从 overrides.ALLOW 派生：双手抄时新增可改键忘同步此表 = 改动静默绕账
        if (!ALLOW.has(k)) continue
        // 列表每次全量 PUT：序列化比较，没实际变化不记账（防「打开-保存」刷审计）
        if (JSON.stringify(before[k] ?? null) === JSON.stringify(after[k] ?? null)) continue
        auditRecord({
          source: 'ui',
          ...(typeof actor === 'string' && actor ? { actor: actor.slice(0, 60) } : {}),
          cluster: url.searchParams.get('cluster') || 'default',
          verb: 'config',
          target: k,
          summary: `${k}: ${fmt(k, before[k])} → ${k in after ? fmt(k, after[k]) : '还原 env'}`,
        })
      }
      if (['llmGatewayBase', 'llmApiKey', 'llmModel', 'llmProviders', 'llmActiveProvider'].some(k => k in patch)) {
        // 热重建模型目录+运行时；F41-4:失败不再吞 200——配置已落盘没错，但运行时
        // 没换成功必须让设置页看见（旧 .catch(()=>{}) 是全仓唯一感知点，被吞后
        // PUT 回 200 而 AI 面继续用旧/坏运行时，用户无从知道要再存一次）
        try {
          await refreshLlmRuntime()
        } catch (e) {
          runtimeRebuildError = e instanceof Error ? e.message : String(e)
        }
      }
    }
    sendJson(res, r.ok ? 200 : 400, runtimeRebuildError ? { ...r, runtimeRebuildError } : r)
    return
  }
  if (req.method === 'POST' && p === '/audit') return await handleAudit(req, res)
  // 待批准写操作清单（FAB 角标：「等你批准」是值班真待办，不能只活在聊天面板里）
  if (req.method === 'GET' && p === '/pending') {
    const cluster = url.searchParams.get('cluster')
    const items = pendingItems().filter((it) => !cluster || it.cluster === cluster)
    // F8-P2:字段全量下发——F7 判「前端无消费方」只查了 Fab,漏了 AiChat 乐观摘除
    // （toolCallId 谓词）与 InspectPage 交班 MD（sessionId 深链）;两字段本就随
    // /ai/sessions* 可见,非新增暴露面
    return sendJson(res, 200, { items })
  }
  if (req.method === 'GET' && p === '/disposition') {
    return sendJson(res, 200, { items: dispList(url.searchParams.get('cluster') ?? 'default') })
  }
  if (req.method === 'POST' && p === '/disposition') {
    const body = await readJsonBody(req)
    const state = body.state
    if (state !== 'acked' && state !== 'ignored' && state !== 'none') throw new HttpError(400, 'state 须为 acked/ignored/none')
    if (typeof body.key !== 'string' || !body.key) throw new HttpError(400, 'key 必填')
    const cluster = typeof body.cluster === 'string' ? body.cluster : 'default'
    const note = typeof body.note === 'string' ? body.note.slice(0, 200) : undefined
    // F30-P3:落盘失败如实 500——恒 200 时 UI 弹「已忽略」但重启后处置复活，
    // 且下面的审计行会替一次没发生的处置背书
    if (!dispRecord({ cluster, key: body.key.slice(0, 300), state, note })) {
      throw new HttpError(500, '处置记录落盘失败（dataDir 只读/磁盘满），处置未生效')
    }
    // 值班决策也是变更：意图层时间线必须查得到「谁把这条异常判成忽略」
    // kind/ns/name 从处置键解析：审计行可跳详情（与 AI disposition_set 路径同构）
    const [, aNs, aKind, ...aRest] = String(body.key).split('/')
    const dActor = typeof body.actor === 'string' && body.actor ? body.actor.slice(0, 60) : undefined
    auditRecord({
      source: 'ui',
      ...(dActor ? { actor: dActor } : {}),
      cluster,
      verb: state === 'none' ? 'unack' : state,
      target: body.key.slice(0, 300),
      kind: aKind || undefined,
      ns: aNs || undefined,
      name: aRest.join('/').replace(/\|[\s\S]*$/, '') || undefined,
      ...(note ? { summary: note } : {}),
    })
    return sendJson(res, 200, { ok: true })
  }
  // 集群巡检：同步跑全集群规则扫描（秒级），返回报告 + 与上次 diff 并持久化
  if (req.method === 'GET' && p === '/inspect') return await handleInspect(req, url, res)
  // 巡检历史报告（前端「历史」下拉；REPORT_CAP 封顶整份返回）
  if (req.method === 'GET' && p === '/reports') {
    const cluster = url.searchParams.get('cluster') ?? 'default'
    // 首页/巡检页常开 = 集群自动纳管后台扫描（此前只有手动点过「开始巡检」的集群才被扫，冷启动自锁）
    touchRecentCluster(cluster)
    return sendJson(res, 200, { items: listReports(cluster), inspectIntervalMin: Number(effective('inspectIntervalMin')), nextScanAt: getScanSched()?.nextAt ?? null })
  }

  sendJson(res, 404, { error: `未知端点：${req.method} ${p}` })
}

async function main() {
  const llm = activeLlm()
  if (!llm.apiKey) {
    log('警告：LLM 密钥未设置（env LLM_API_KEY 或「设置 → AI 服务」），网关要求鉴权时 /chat 将不可用')
  }
  await modelRuntime() // 生成 models.json 并初始化运行时（配置错误快速失败）
  server.listen(config.port, config.host, () => {
    log(
      `listening on http://${config.host}:${config.port}` +
        ` | data=${config.dataDir} | llm=${llm.baseUrl ? `${llm.label} ${llm.baseUrl}` : '(未配置)'} (${effective('llmModel')})` +
        ` | providers=${providerSpecs().length}` +
        ` | backend=${config.backendBase}`,
    )
  })
}

// 优雅退出：entrypoint 的 SIGTERM 转进来时，关掉监听并释放所有会话
let shuttingDown = false
/** @param {string} sig */
async function shutdown(sig) {
  if (shuttingDown) return
  shuttingDown = true
  log(`${sig} received, shutting down`)
  try {
    server.close()
    for (const rec of registry.records.values()) {
      if (rec.session.isStreaming) {
        try {
          await rec.session.abort()
        } catch {
          /* 忽略 */
        }
      }
    }
    registry.disposeAll()
  } catch (e) {
    log('shutdown error:', e instanceof Error ? e.message : String(e))
  }
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

main().catch((e) => {
  console.error('[ai-exec] fatal:', e)
  process.exit(1)
})

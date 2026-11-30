// @ts-check
/**
 * 会话注册表：sessionId 由服务端分配（pi SessionManager 用 uuidv7），
 * 持久 JSONL 存于 sessionDir；LRU 上限控制常驻内存的 AgentSession 数量。
 *
 * 一个会话 = 一条 pi 会话（JSONL）+ 一个可变 clusterRef（工具执行时读取当前集群）。
 * 业务字段（cluster）pi 会话格式不承载 → 侧车 meta 文件（metaDir/<id>.json）。
 */
import { readFileSync, rmSync } from 'node:fs'
import { writeAtomic } from './atomic.js'
import { join } from 'node:path'
import { createAgentSession, DefaultResourceLoader, SessionManager } from '@earendil-works/pi-coding-agent'
import { config } from './config.js'
import { effective } from './overrides.js'
import { modelRuntime, resolveModel } from './model.js'
import { SYSTEM_PROMPT } from './prompt.js'
import { createK8sExtension } from './tools.js'
import { createPermState, clearPendingForSession } from './permissions.js'

/** @typedef {import('@earendil-works/pi-coding-agent').AgentSession} AgentSession */

/**
 * @typedef {object} SessionRecord
 * @property {AgentSession} session
 * @property {string} id
 * @property {{ value: string }} clusterRef 当前集群（每轮 /ai/chat 前更新）
 * @property {{ mode: 'readonly' | 'confirm' | 'full' }} permRef 工具执行权限（每轮 /ai/chat 前更新）
 * @property {{ write: null | ((chunk: Record<string, unknown>) => void),
 *              onPause: null | (() => void) }} sseRef 当前活跃请求的 SSE write + 确认门挂起回调（run 归属期间设置）
 * @property {number} lastActivity
 * @property {string | null} owner 当前 run 的归属请求 id（客户端断开时仅归属方触发 abort）
 */

/** 读会话侧车元数据（cluster）。三态（F40-P2，供集群闸 fail-closed）：
 *  string=绑定集群；null=侧车不存在（新会话）；undefined=存在但读不到/坏档
 *  ——不得与「不存在」合并，否则半截/坏档 meta（满盘、进程崩）或读盘故障会静默解除集群绑定闸 */
/** @param {string} sessionId @returns {string | null | undefined} */
export function readMeta(sessionId) {
  try {
    const raw = readFileSync(join(config.metaDir, `${sessionId}.json`), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed.cluster === 'string' ? parsed.cluster : null
  } catch (e) {
    return e && typeof e === 'object' && 'code' in e && /** @type {{code?: string}} */ (e).code === 'ENOENT' ? null : undefined
  }
}

/** 集群闸取绑定（F41-2）：readMeta 三态之上加内存权威回落。
 *  EINTR/EMFILE/EACCES 等瞬时读故障与真坏档同落 undefined——常驻会话的
 *  registry.clusterRef 本就是权威绑定，旧写法把它一并谎报「元数据损坏」403，
 *  且闸在 acquire 之前，坏档永无被重写自愈的机会。内存也查不到才维持 fail-closed。
 *  @param {string} sessionId @param {{ peek: (id: string) => unknown }} registry
 *  @returns {string | null | undefined} */
export function boundCluster(sessionId, registry) {
  const bound = readMeta(sessionId)
  if (bound !== undefined) return bound
  const mem = /** @type {{ clusterRef?: { value?: string } } | null | undefined} */ (
    registry.peek(sessionId)
  )?.clusterRef?.value
  return typeof mem === 'string' && mem ? mem : undefined
}

/** 写会话侧车元数据 */
/** @param {string} sessionId @param {string} cluster */
export function writeMeta(sessionId, cluster) {
  // F40-P2:tmp+rename 原子落盘（overrides.js F31-P3 同口径）——裸 writeFileSync
  // 以 'w' 打开先截断，满盘/进程崩留 0 字节 meta，readMeta 从此恒 null=「没绑集群」，
  // server.js 两道换集群 403 闸（判据 bound && …）整体短路，已挂起审批卡的会话
  // 被静默改绑到别的集群
  const file = join(config.metaDir, `${sessionId}.json`)
  // F41-1:委托 writeAtomic——写中途失败（ENOSPC/EACCES）自动清 tmp 残档
  writeAtomic(file, JSON.stringify({ cluster }, null, 0))
}

export class SessionRegistry {
  constructor() {
    /** @type {Map<string, SessionRecord>} */
    this.records = new Map()
    /**
     * 冷加载在途表（F2-P2）：miss 后 _build 数百 ms 才 _put，同 id 并发冷加载
     * （webhook 深链 ?session= 双开是设计内动线）会建两个 AgentSession 写同一 JSONL 互踩，
     * 被覆盖者无处 dispose、闭包与订阅永久驻留。
     * @type {Map<string, Promise<SessionRecord>>}
     */
    this._loading = new Map()
  }

  /** @param {string} id @returns {SessionRecord | null} 已加载会话（不触发从磁盘恢复） */
  peek(id) {
    return this.records.get(id) ?? null
  }

  /**
   * 获取（必要时创建/恢复）会话。
   * @param {string | null} sessionId 缺省 → 新建（服务端分配 id）
   * @param {string} cluster
   * @param {string | undefined} modelId 每请求模型覆盖（P1 目录里只有默认模型）
   * @returns {Promise<SessionRecord>}
   */
  async acquire(sessionId, cluster, modelId) {
    this._evictIfFull()

    if (sessionId) {
      const existing = this.records.get(sessionId)
      if (existing) {
        existing.clusterRef.value = cluster
        existing.lastActivity = Date.now()
        if (modelId) await this._applyModel(existing, modelId)
        writeMeta(sessionId, cluster)
        return existing
      }
      const path = SessionManager.findById(config.workspaceDir, sessionId, config.sessionDir)
      if (!path) {
        const e = /** @type {Error & { code?: string }} */ (new Error('会话不存在'))
        e.code = 'NOT_FOUND'
        throw e
      }
      const sm = SessionManager.open(path, config.sessionDir, config.workspaceDir)
      const inflight = this._loading.get(sessionId)
      if (inflight) {
        // 复用同 id 在途 build；自己的 cluster/model 语义照常落到复用的 rec 上
        const rec = await inflight
        rec.clusterRef.value = cluster
        rec.lastActivity = Date.now()
        if (modelId) await this._applyModel(rec, modelId)
        writeMeta(sessionId, cluster)
        return rec
      }
      const p = this._build(sm, sm.getSessionId(), cluster, modelId)
        .then((rec) => {
          this._put(rec)
          return rec
        })
        .finally(() => this._loading.delete(sessionId))
      this._loading.set(sessionId, p)
      return p
    }

    const sm = SessionManager.create(config.workspaceDir, config.sessionDir)
    const rec = await this._build(sm, sm.getSessionId(), cluster, modelId)
    this._put(rec)
    return rec
  }

  /**
   * 回收刚 acquire 却无消息即断连的会话（F7-P3）：冷加载数百 ms 期间客户端已走,
   * 曾让零消息会话永久驻留 records+metaDir（历史列表幽灵行,无回收路径）。
   * 调用方负责先确认 messages 为空;这里只保证 dispose 与侧车一并清掉。
   * @param {string} id
   */
  drop(id) {
    const rec = this.records.get(id)
    if (!rec) return
    this.records.delete(id)
    clearPendingForSession(id)
    try {
      rec.session.dispose()
    } catch {
      /* 已释放 */
    }
    try {
      rmSync(join(config.metaDir, `${id}.json`))
    } catch {
      /* 侧车本就不存在 */
    }
  }

  /** 全量释放（进程退出时） */
  disposeAll() {
    for (const rec of this.records.values()) {
      clearPendingForSession(rec.id)
      try {
        rec.session.dispose()
      } catch {
        /* 忽略 */
      }
    }
    this.records.clear()
  }

  // ---------- 内部 ----------

  /** @private */
  /** @param {SessionRecord} rec */
  _put(rec) {
    this.records.set(rec.id, rec)
    // F25-P3:容量闸只在 acquire 入口查——并发冷加载全部越过入口后 _put 无闸
    // 无限 set（max=3 并发 6 → size 6，每个常驻 AgentSession 背着
    // ResourceLoader+闭包）。插入侧超限即逐出最旧 idle，与入口闸同 rule
    // F27-P1:必须排除刚插入的这条——其余全 busy（挂审批门的 parked run
    // isStreaming 也为真）时唯一 idle 候选就是它自己,自逐出=把 dispose 过的
    // 会话 return 给 handleChat:run 照跑（LLM 真被调、消息落盘、写工具过门）
    // 但事件进不了 adapter → 用户端空白回复无错误帧,peek 未命中 → abort 失效。
    // 全 busy 时宁可软超限一条,也不 dispose 已交付调用方的会话
    if (this.records.size > config.maxActiveSessions) this._evictIfFull(rec.id)
  }

  /** @private */
  /** @param {SessionRecord} rec @param {string} modelId @returns {Promise<void>} */
  async _applyModel(rec, modelId) {
    const current = rec.session.model
    if (current && (current.id === modelId || `${current.provider}/${current.id}` === modelId)) return
    const model = await resolveModel(modelId)
    if (current && current.provider === model.provider && current.id === model.id) return
    try {
      await rec.session.setModel(model)
    } catch {
      // 目标模型无凭据等：保持当前模型
    }
  }

  /** @private */
  /**
   * @param {import('@earendil-works/pi-coding-agent').SessionManager} sm
   * @param {string} id
   * @param {string} cluster
   * @param {string | undefined} modelId
   * @returns {Promise<SessionRecord>}
   */
  async _build(sm, id, cluster, modelId) {
    const clusterRef = { value: cluster }
    // 默认写确认（真实集群写操作先过用户批准；每轮 /chat 可切换，见 server.js）
    const permRef = createPermState('confirm')
    const sseRef = { write: null, onPause: null }
    const loader = new DefaultResourceLoader({
      cwd: config.workspaceDir,
      agentDir: config.agentDir,
      extensionFactories: [createK8sExtension(clusterRef, permRef, id, sseRef)],
      // 集群身份进 system prompt：多集群轮值下 AI 的每条变更/结论必须点名集群（工具默认作用域=本会话绑定集群）
      systemPrompt: `${SYSTEM_PROMPT}\n\n本会话绑定集群「${cluster}」：所有工具默认作用于它；汇报任何变更或结论时点名该集群。`,
      // 本服务不需要 pi 的技能/模板/主题/上下文文件发现
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    })
    await loader.reload()
    // 默认模型读生效值而非 env 底座（F1-P3）：UI 覆盖过 llmModel 后，直连 API/空模型列表
    // 路径拿 env 旧名解析=按不存在的名解析
    const model = await resolveModel(modelId ?? effective('llmModel'))
    const { session } = await createAgentSession({
      cwd: config.workspaceDir,
      agentDir: config.agentDir,
      modelRuntime: await modelRuntime(),
      model,
      // vLLM 关思考（配合 models.json samplingParams.reasoning_effort:"none"）
      thinkingLevel: 'off',
      // SDK 等价 --no-builtin-tools：禁默认内置工具，仅保留 extension 注册的 k8s 工具
      noTools: 'builtin',
      resourceLoader: loader,
      sessionManager: sm,
    })
    writeMeta(id, cluster)
    return { session, id, clusterRef, permRef, sseRef, lastActivity: Date.now(), owner: null }
  }

  /**
   * 超出上限时淘汰最久未用的空闲会话（busy 的不动）。
   * @param {string} [excludeId] 刚插入的 id（_put 传入）：永不逐出，见 _put F27-P1
   */
  _evictIfFull(excludeId) {
    // F26-P3:单发逐出只消化 1 条越限——并发风暴越限后（如 6 条 streaming 转 idle
    // 再插入）size 永久停在超限值,与模块头「常驻 ≤ maxActiveSessions」承诺不符;
    // 循环到 ≤max。
    // F27-P1（更正本注释旧稿的失实说法）:入口闸 size==max 时旧逻辑逐 1「预腾位」,
    // while 版不再逐——腾位挪到插入侧（victim 同为最旧 idle,只是时机在建会话后,
    // 瞬态 max+1）;全 busy 时两版都腾不出位,现版选择软超限
    while (this.records.size > config.maxActiveSessions) {
      const idle = [...this.records.values()]
        .filter((r) => !r.session.isStreaming && r.id !== excludeId)
        .sort((a, b) => a.lastActivity - b.lastActivity)
      const victim = idle[0]
      if (!victim) return
      this.records.delete(victim.id)
      clearPendingForSession(victim.id)
      try {
        victim.session.dispose()
      } catch {
        /* 忽略 */
      }
    }
  }
}

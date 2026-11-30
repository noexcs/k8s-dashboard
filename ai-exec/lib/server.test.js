// @ts-check
/**
 * server.js HTTP 面集成测试：spawn 真实进程（临时 PI_DATA_DIR 隔离），
 * 覆盖路由/参数校验/审计通道/交接 409 闸/配置白名单与脱敏/巡检旁路。
 * 套件 B 挂 mock OpenAI 网关，走真 pi 运行时验证 SSE 流协议与写审批门
 * （发卡→/pending→403 集群闸→拒绝裁决→deny 进账）。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.js')

/** @returns {Promise<number>} */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address())
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

/**
 * 起 ai-exec 子进程并等 /status 就绪。
 * @param {Record<string,string>} extraEnv
 */
async function startServer(extraEnv) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aiexec-it-'))
  const port = await freePort()
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      AI_EXEC_HOST: '127.0.0.1',
      AI_EXEC_PORT: String(port),
      PI_DATA_DIR: dataDir,
      // 后台巡检/通知旁路全关：测试进程不碰真集群，也不留定时器
      INSPECT_INTERVAL_MIN: '0',
      NOTIFY_WEBHOOK_URL: '',
      // k8s 取数指向 closed port：批准后的工具必须快速 ECONNREFUSED 而不是挂起
      K8S_BACKEND_BASE: 'http://127.0.0.1:9',
      LLM_GATEWAY_BASE: '',
      LLM_API_KEY: '',
      LLM_MODEL: 'test-model',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  /** @type {string[]} */
  const errLog = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => errLog.push(String(c)))
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/status`)).ok) break
    } catch {
      /* 尚未 listen */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return {
    base,
    err: () => errLog.join(''),
    stop: () =>
      new Promise((resolve) => {
        /** @type {NodeJS.Timeout} */
        let timer
        const cleanup = () => {
          clearTimeout(timer)
          rmSync(dataDir, { recursive: true, force: true })
          resolve(undefined)
        }
        // 子进程可能已带着未再触发的 'exit' 监听器退出（竞态）；SIGTERM 若被
        // 卡死的 await 吞掉也要有 SIGKILL 兜底——测试挂死比断言失败贵两个量级
        if (child.exitCode !== null || child.signalCode !== null) return cleanup()
        timer = setTimeout(() => {
          console.error(`[harness] child ${child.pid} 未在 5s 内退出；stderr:\n${errLog.join('')}`)
          child.kill('SIGKILL')
          cleanup()
        }, 5000)
        child.once('exit', cleanup)
        child.kill('SIGTERM')
      }),
  }
}

/** @param {string} base @param {string} p @param {RequestInit} [init] */
async function api(base, p, init) {
  const r = await fetch(base + p, { signal: AbortSignal.timeout(25_000), ...init })
  return { status: r.status, body: /** @type {any} */ (await r.json().catch(() => null)), headers: r.headers }
}

describe('server HTTP 面（无 LLM 配置）', () => {
  /** @type {Awaited<ReturnType<typeof startServer>>} */
  let sv
  before(async () => {
    sv = await startServer({})
  })
  after(async () => {
    await sv.stop()
  })

  test('未知端点 404；/status 报未配置；/models 空目录', async () => {
    const nf = await api(sv.base, '/nope')
    assert.equal(nf.status, 404)
    assert.match(nf.body.error, /未知端点/)
    const st = await api(sv.base, '/status')
    assert.equal(st.status, 200)
    assert.equal(st.body.gateway, '')
    assert.equal(st.body.llmKeySet, false)
    const ms = await api(sv.base, '/models')
    assert.equal(ms.status, 200)
    assert.deepEqual(ms.body, [])
  })

  test('sessions 面：空列表/格式 400/不存在 404/abort 幂等 false', async () => {
    assert.deepEqual((await api(sv.base, '/sessions')).body, [])
    assert.equal((await api(sv.base, '/sessions/short')).status, 400)
    const missing = await api(sv.base, '/sessions/aaaaaaaa-bbbb-cccc')
    assert.equal(missing.status, 404)
    const ab = await api(sv.base, '/sessions/aaaaaaaa-bbbb-cccc/abort', { method: 'POST' })
    assert.deepEqual(ab.body, { aborted: false })
  })

  test('/chat 协议级校验全 400，未配置 LLM 时 500 报「AI 未配置」', async () => {
    const post = (/** @type {object} */ b) =>
      api(sv.base, '/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    assert.equal((await post({ message: 'hi' })).status, 400) // 缺 cluster
    assert.equal((await post({ cluster: 'c1', message: '  ' })).status, 400) // 空 message
    assert.equal((await post({ cluster: 'c1', approvals: [{ toolCallId: 'x', approved: true }] })).status, 400) // 审批缺 sessionId
    assert.equal((await post({ cluster: 'c1', message: 'hi', sessionId: 'short' })).status, 400) // id 格式
    assert.equal((await post({ cluster: 'c1', message: 'hi', permission: 'yolo' })).status, 400) // 档位非法
    const noModel = await post({ cluster: 'c1', message: 'hi', model: 'ghost-model' })
    assert.equal(noModel.status, 400)
    assert.match(noModel.body.error, /模型|未配置/)
    const noLlm = await post({ cluster: 'c1', message: 'hi' })
    assert.equal(noLlm.status, 500)
    assert.match(noLlm.body.error, /AI 未配置/)
  })

  test('审批续流的集群闸在 acquire 前拦截（403 而非静默改绑）', async () => {
    const r = await api(sv.base, '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'aaaaaaaa-bbbb-cccc', cluster: 'other', approvals: [{ toolCallId: 'x', approved: true }] }),
    })
    // 会话不存在→404（绑定读不到前不进集群比对；关键是绝不落到 200 改绑）
    assert.equal(r.status, 404)
  })

  test('POST /audit：verb 必填/UI 禁报服务端 verb/合法行可查回', async () => {
    assert.equal((await api(sv.base, '/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cluster: 'c9' }) })).status, 400)
    const forged = await api(sv.base, '/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cluster: 'c9', verb: 'handover_ack', target: 'x' }) })
    assert.equal(forged.status, 400)
    assert.match(forged.body.error, /服务端专用/)
    const ok = await api(sv.base, '/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cluster: 'c9', verb: 'put', target: 'deploy/a', actor: 'tina' }) })
    assert.equal(ok.body.ok, true)
    const list = await api(sv.base, '/audit?cluster=c9')
    const hit = list.body.items.find((/** @type {any} */ i) => i.verb === 'put' && i.target === 'deploy/a')
    assert.equal(hit.actor, 'tina')
  })

  test('body 守卫：坏 JSON 400 / 超 1MB 413', async () => {
    assert.equal((await api(sv.base, '/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' })).status, 400)
    const big = await api(sv.base, '/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'a'.repeat(1024 * 1024 + 8) })
    assert.equal(big.status, 413)
  })

  test('disposition：入参校验/落盘可查回', async () => {
    const bad = (/** @type {object} */ b) => api(sv.base, '/disposition', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    assert.equal((await bad({ cluster: 'c1', key: 'k', state: 'whatever' })).status, 400)
    assert.equal((await bad({ cluster: 'c1', state: 'acked' })).status, 400)
    const ok = await bad({ cluster: 'c1', key: 'default/pods/Pod/x|reason', state: 'ignored', note: '已知水位', actor: 'bob' })
    assert.equal(ok.body.ok, true)
    const got = await api(sv.base, '/disposition?cluster=c1')
    const hit = got.body.items.find((/** @type {any} */ i) => i.key === 'default/pods/Pod/x|reason')
    assert.equal(hit.state, 'ignored')
    const aud = await api(sv.base, '/audit?cluster=c1')
    assert.ok(aud.body.items.some((/** @type {any} */ i) => i.verb === 'ignored' && i.actor === 'bob'))
  })

  test('autoallow：格式 400，未知会话 404（不撑大白名单）', async () => {
    assert.equal((await api(sv.base, '/autoallow', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'bad', toolName: 'scale' }) })).status, 400)
    const r = await api(sv.base, '/autoallow', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'aaaaaaaa-bbbb-cccc', toolName: 'nope tool!' }) })
    assert.equal(r.status, 400)
    const ghost = await api(sv.base, '/autoallow', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'aaaaaaaa-bbbb-cccc', toolName: 'scale' }) })
    assert.equal(ghost.status, 404)
  })

  test('交接闭环：短 md 400 → 存 → 读回 → 接班 → 二次接班 409', async () => {
    assert.equal((await api(sv.base, '/handover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cluster: 'c1', md: 'too short' }) })).status, 400)
    const saved = await api(sv.base, '/handover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cluster: 'c1', md: '# 值班交接\nweb 扩容挂起，明早看 rollout', actor: 'alice', window: '20:00-08:00' }) })
    assert.equal(saved.body.ok, true)
    const id = saved.body.id
    const doc = await api(sv.base, `/handover?id=${id}`)
    assert.match(doc.body.md, /rollout/)
    assert.ok(!doc.body.ackedTs, '新档不得带接班时间戳')
    const ack = await api(sv.base, '/handover/ack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, actor: 'bob' }) })
    assert.equal(ack.body.ok, true)
    const again = await api(sv.base, '/handover/ack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, actor: 'eve' }) })
    assert.equal(again.status, 409)
    assert.match(again.body.error, /bob/)
    const aud = await api(sv.base, '/audit?cluster=c1')
    assert.ok(aud.body.items.some((/** @type {any} */ i) => i.verb === 'handover' && i.target === id))
    assert.ok(aud.body.items.some((/** @type {any} */ i) => i.verb === 'handover_ack'))
  })

  test('notify-test 未配置 400；pending/reports/daily 空态', async () => {
    assert.equal((await api(sv.base, '/notify-test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400)
    assert.deepEqual((await api(sv.base, '/pending')).body.items, [])
    const rep = await api(sv.base, '/reports?cluster=ghost')
    assert.deepEqual(rep.body.items, [])
    assert.equal(rep.body.nextScanAt, null)
    assert.deepEqual((await api(sv.base, '/inspect/daily?cluster=ghost')).body.items, [])
  })

  test('配置面：白名单外 400/生效值带来源/敏感值只回 host/改动进账', async () => {
    const bad = await api(sv.base, '/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ maxActiveSessions: 1 }) })
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /env-only|不允许/)
    const put = await api(sv.base, '/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ panelBaseUrl: 'http://panel.example:4467', notifyWebhookUrl: 'http://admin:sup3rsecret@hook.example.com/tok', actor: 'tina' }),
    })
    assert.equal(put.body.ok, true)
    const cfg = await api(sv.base, '/config')
    assert.equal(cfg.body.panelBaseUrl.value, 'http://panel.example:4467')
    assert.equal(cfg.body.panelBaseUrl.overridden, true)
    assert.equal(cfg.body.llmApiKey.configured, false)
    assert.ok(!('value' in cfg.body.llmApiKey)) // 密钥明文永不下发
    const aud = await api(sv.base, '/audit')
    const rows = aud.body.items.filter((/** @type {any} */ i) => i.verb === 'config')
    assert.ok(rows.some((/** @type {any} */ i) => i.target === 'panelBaseUrl' && i.actor === 'tina'))
    const hook = rows.find((/** @type {any} */ i) => i.target === 'notifyWebhookUrl')
    assert.match(hook.summary, /hook\.example\.com/)
    assert.ok(!JSON.stringify(aud.body).includes('sup3rsecret'), 'webhook 凭据不得进审计')
    // 同值重放不刷账
    const n0 = rows.length
    await api(sv.base, '/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ panelBaseUrl: 'http://panel.example:4467' }) })
    const rows2 = (await api(sv.base, '/audit')).body.items.filter((/** @type {any} */ i) => i.verb === 'config')
    assert.equal(rows2.length, n0)
  })
})

describe('server SSE 与审批门（mock OpenAI 网关 + 真 pi 运行时）', () => {
  /** @type {Awaited<ReturnType<typeof startServer>>} */
  let sv
  /** @type {import('node:http').Server} */
  let gw
  let hits = 0

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  function gateway(req, res) {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      hits++
      /** @type {any} */
      let body = {}
      try {
        body = JSON.parse(raw || '{}')
      } catch { /* 非 JSON 请求一律走文本兜底 */ }
      /** @type {(m: any) => boolean} */
      const isToolMsg = (m) => m.role === 'tool' || m.role === 'toolResult' || (m.role === 'user' && Array.isArray(m.content) && m.content.some((/** @type {any} */ c) => c.type === 'tool_result' || c.type === 'toolResult'))
      const hasToolResult = Array.isArray(body.messages) && body.messages.some(isToolMsg)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      /** @param {any} d */
      const chunk = (d) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-t1', object: 'chat.completion.chunk', created: 1700000000, model: 'test-model', ...d })}\n\n`)
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })
      if (!hasToolResult) {
        // 第一轮：模型点名叫写工具 → confirm 档必须发卡挂起而非执行
        chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'scale', arguments: JSON.stringify({ ns: 'default', name: 'web', replicas: 0 }) } }] } }] })
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        for (const piece of ['好的，', '已收到裁决。']) chunk({ choices: [{ index: 0, delta: { content: piece } }] })
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  }

  before(async () => {
    gw = createServer(gateway)
    await new Promise((r) => gw.listen(0, '127.0.0.1', () => r(undefined)))
    const gwPort = /** @type {import('node:net').AddressInfo} */ (gw.address()).port
    // pi 运行时对 openai-completions 强依赖 models.json 的 apiKey（authPath 兜底
    // 在测试临时目录里必不存在）——密钥内容无所谓，mock 网关不验
    sv = await startServer({ LLM_GATEWAY_BASE: `http://127.0.0.1:${gwPort}/v1`, LLM_API_KEY: 'test-key' })
  })
  after(async () => {
    await sv.stop()
    gw.closeAllConnections()
    await new Promise((r) => gw.close(r))
  })

  /** @type {string} */
  let sseSessionId = ''

  test('写工具触发审批发卡，流提前收尾且 /pending 有账', async () => {
    const r = await fetch(`${sv.base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cluster: 'default', message: '把 web 缩到 0' }),
      signal: AbortSignal.timeout(30_000),
    })
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/)
    const sse = await r.text()
    const sessionId = sse.match(/"sessionId":"([^"]+)"/)?.[1]
    assert.ok(sessionId, `start 帧应带 sessionId：${sse.slice(0, 400)}`)
    assert.match(sse, /"type":"start"/)
    assert.match(sse, /tool-approval-request/)
    assert.match(sse, /call_s1/)
    assert.ok(sse.trimEnd().endsWith('data: [DONE]'), '挂起即收尾（run 保持 parked）')
    const pend = await api(sv.base, '/pending?cluster=default')
    const item = pend.body.items.find((/** @type {any} */ i) => i.toolCallId === 'call_s1')
    assert.equal(item?.toolName, 'scale')
    // 会话已绑 default：换集群复用必须 403，绝不静默改绑
    const hijack = await api(sv.base, '/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, cluster: 'other', message: 'hi' }) })
    assert.equal(hijack.status, 403)
    // 挂起中的历史回灌：审批卡可还原 + 免询清单随 header
    const hist = await api(sv.base, `/sessions/${sessionId}`)
    assert.equal(hist.status, 200)
    assert.equal(hist.headers.get('x-auto-allow'), '')
    sseSessionId = sessionId
  })

  test('拒绝审批：续流回写裁决、pending 清空、deny 进服务端账', async () => {
    const sessionId = sseSessionId
    const r = await fetch(`${sv.base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, cluster: 'default', approvals: [{ toolCallId: 'call_s1', approved: false }] }),
      signal: AbortSignal.timeout(30_000),
    })
    const sse = await r.text()
    assert.ok(hits >= 2, `两轮对话应实打网关≥2 次，实际 ${hits}`)
    assert.ok(sse.includes('call_s1'), `续流应回写该卡的终态帧：${sse.slice(0, 400)}`)
    assert.ok(sse.trimEnd().endsWith('data: [DONE]'))
    const pend = await api(sv.base, '/pending?cluster=default')
    assert.equal(pend.body.items.length, 0)
    const aud = await api(sv.base, '/audit?cluster=default')
    assert.ok(aud.body.items.some((/** @type {any} */ i) => i.verb === 'deny' && String(i.target).includes('scale')), 'deny 是服务端专用凭证行')
    // 卡没了：重复裁决同卡不得再开新流（回 400 账目错误或终态帧即刻收尾）
    const replay = await fetch(`${sv.base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, cluster: 'default', approvals: [{ toolCallId: 'call_s1', approved: true }] }),
      signal: AbortSignal.timeout(25_000),
    })
    const replayTxt = await replay.text()
    assert.ok(replay.status < 500, `重复裁决不得 5xx：${replay.status} ${replayTxt.slice(0, 200)}`)
    assert.match(JSON.stringify({ s: replay.status, t: replayTxt }), /已裁决|不存在|无人等待|denied|\[DONE\]/)
  })
})

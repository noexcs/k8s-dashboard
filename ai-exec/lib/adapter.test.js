// @ts-check
/**
 * observer 门 → onActivate 契约（排队并发修复的承重机制）：
 * server.js 靠这个钩子把 sseRef.write/onPause 与 owner 接到排队 run——
 * 钩子不触发 = 该 run 的审批帧静默丢失（10 分钟自动拒）；误触发 = 抢走前一 run 的归属。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UIMessageStreamAdapter } from './adapter.js'

/** @param {string|null} waitForUserText */
function makeAdapter(waitForUserText) {
  /** @type {Record<string, unknown>[]} */
  const frames = []
  const adapter = new UIMessageStreamAdapter({
    write: (c) => frames.push(c),
    sessionId: 's-test',
    waitForUserText: waitForUserText ?? undefined,
  })
  return { adapter, frames }
}

/** @param {string} role @param {string} text */
const userMsg = (role, text) =>
  /** @type {any} */ ({ type: 'message_end', message: { role, content: [{ type: 'text', text }] } })

test('observer 门：自己的 user message 投递时触发 onActivate（排队 run 接管 sseRef 的唯一入口）', () => {
  const { adapter } = makeAdapter('第二条消息')
  let activated = 0
  adapter.onActivate = () => { activated++ }
  adapter.onEvent(userMsg('user', '第一条消息')) // 别人的：门继续等
  assert.equal(activated, 0)
  adapter.onEvent(userMsg('user', '第二条消息'))
  assert.equal(activated, 1, '匹配 user message_end 必须触发一次接管回调')
  assert.equal(adapter.activated, true)
})

test('observer 门：assistant 消息与 agent_settled 不触发 onActivate', () => {
  const { adapter } = makeAdapter('q')
  let activated = 0
  adapter.onActivate = () => { activated++ }
  adapter.onEvent(userMsg('assistant', 'q'))
  adapter.onEvent(/** @type {any} */ ({ type: 'agent_end' }))
  assert.equal(activated, 0)
  adapter.onEvent(/** @type {any} */ ({ type: 'agent_settled' }))
  assert.equal(activated, 0, 'run 没赶上就被 settled 收尾，不得接管归属')
  assert.equal(adapter.finished, true)
})

test("activate()（'started' 归属路径）同样触发 onActivate，且重复事件不二次触发", () => {
  const { adapter } = makeAdapter(null) // 非 observer 模式
  let activated = 0
  adapter.onActivate = () => { activated++ }
  adapter.activate()
  assert.equal(activated, 1)
  adapter.onEvent(userMsg('user', 'q')) // 激活后的常规事件
  assert.equal(activated, 1, '归属交接每请求恰好一次，否则 sseRef 会被后到事件反复改写')
})

// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toUIMessages } from './ui-message.js'

/** @type {any} */
const call = { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'apply_yaml', arguments: { yaml: 'a' } }] }
/** @type {any} */
const resultOk = { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'applied 1' }], details: { applied: 1 } }
/** @type {any} */
const resultErr = { role: 'toolResult', toolCallId: 't1', isError: true, content: [{ type: 'text', text: 'conflict' }] }

test('F22-P1:完成会话回填后不得残留 stale/errorText（写已生效不许谎报未生效）', () => {
  const rows = toUIMessages([call, resultOk], new Set(), true)
  const p = /** @type {any} */ (rows[0] ?? {}).parts[0]
  assert.equal(p.state, 'output-available')
  assert.equal(p.stale, undefined)
  assert.equal(p.errorText, undefined)
  assert.deepEqual(p.output, { applied: 1 })
})

test('F22-P1:真失败刷新后仍是失败账（不被 stale 吞）', () => {
  const rows = toUIMessages([call, resultErr], new Set(), true)
  const p = /** @type {any} */ (rows[0] ?? {}).parts[0]
  assert.equal(p.state, 'output-error')
  assert.equal(p.stale, undefined)
  assert.equal(p.errorText, 'conflict')
})

test('无结果且已断线仍标 stale；挂起审批还原 approval 不被动', () => {
  const dead = /** @type {any} */ ((toUIMessages([call], new Set(), true)[0] ?? {}).parts?.[0])
  assert.equal(dead.stale, true)
  const awaiting = /** @type {any} */ ((toUIMessages([call], new Set(['t1']), true)[0] ?? {}).parts?.[0])
  assert.equal(awaiting.state, 'approval-requested')
  assert.deepEqual(awaiting.approval, { id: 't1' })
  assert.equal(awaiting.stale, undefined)
})

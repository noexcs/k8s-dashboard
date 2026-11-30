// @ts-check
/**
 * F37/F38 回归闸(运行级,F38Exec 探针转正):
 * ① Secret diff_yaml 免批外带守卫——data/stringData 与 last-applied-configuration
 *    注解双路内嵌现值,from/to 必须抹除;ConfigMap 对照组必须照常回显(证明抹除
 *    生效而非 diff 缺行)。
 * ② diagnose 工作负载事件严格 kind 归属——Warning 只挂 Deployment/web 时,同名
 *    StatefulSet/web 的异常不得借 byName 裸名兜底捡到它(F35-P3 张冠李戴);
 *    bad() 的 ?? 兜底曾把 lookupKind 的严格 null 又落回 lookup,把本修复整成死
 *    代码(F38-P2),删「undefined 才兜底」的区分必红。
 * 手法同 wait-budget.test.js:import 前替换全局 fetch,零 socket。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.PI_DATA_DIR = mkdtempSync(join(tmpdir(), 'kcts-insightrt-'))
process.env.K8S_BACKEND_BASE = 'http://stub:1'

const SECRET_LEAK_A = 'S3CRET_FROM_CLUSTER'
const SECRET_LEAK_B = 'TOK_FROM_CLUSTER'
const NEWINPUT = 'NEWINPUT_B64VAL'
const DEP_ONLY_MARK = 'DEP_ONLY_EVENT_MARKER'
const SS_ONLY_MARK = 'SS_ONLY_EVENT_MARKER'
const lastApplied = `{"kind":"Secret","data":{"password":"${SECRET_LEAK_A}","token":"${SECRET_LEAK_B}"}}`

const routes = {
  '/clusters/probe/apis': { groups: [{ name: 'core', preferredVersion: { groupVersion: 'v1' } }] },
  '/clusters/probe/api/v1': { resources: [
    { name: 'secrets', kind: 'Secret', namespaced: true },
    { name: 'configmaps', kind: 'ConfigMap', namespaced: true },
  ] },
  '/clusters/probe/api/v1/namespaces/t/secrets/db': {
    apiVersion: 'v1', kind: 'Secret',
    metadata: { name: 'db', namespace: 't', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': lastApplied }, resourceVersion: '9' },
    type: 'Opaque', data: { password: 'Q0xVU1RFUl9EQVRB' },
  },
  '/clusters/probe/api/v1/namespaces/t/configmaps/cm': {
    apiVersion: 'v1', kind: 'ConfigMap',
    metadata: { name: 'cm', namespace: 't', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': 'OLD_CM_ANNOTATION_VALUE' } },
    data: { app: 'old-value' },
  },
  '/clusters/probe/api/v1/namespaces/ns1/events': { items: [
    { type: 'Warning', reason: 'FailedCreate', message: DEP_ONLY_MARK, involvedObject: { kind: 'Deployment', name: 'web', namespace: 'ns1' }, lastTimestamp: '2026-11-30T10:00:00Z' },
  ] },
  '/clusters/probe/api/v1/namespaces/ns2/events': { items: [
    { type: 'Warning', reason: 'FailedCreatePod', message: SS_ONLY_MARK, involvedObject: { kind: 'StatefulSet', name: 'web', namespace: 'ns2' }, lastTimestamp: '2026-11-30T10:00:00Z' },
  ] },
}

const wl = (/** @type {string} */ kind) => ({
  apiVersion: 'apps/v1', kind,
  metadata: { name: 'web', namespace: 'x' },
  spec: { replicas: 1 },
  status: { readyReplicas: 0, replicas: 0, updatedReplicas: 0, conditions: [{ type: 'Progressing', status: 'False', reason: 'Progressing', lastTransitionTime: '2026-11-30T09:00:00Z' }] },
})
const EMPTY = { items: [] }

globalThis.fetch = async (/** @type {RequestInfo | URL} */ url) => {
  const p = new URL(String(url)).pathname.replace(/^\/clusters\/[^/]+/, '')
  const full = `/clusters/probe${p}`
  /** @type {unknown} */
  let body
  if (full in routes) body = routes[/** @type {keyof typeof routes} */ (full)]
  else if (/\/namespaces\/(ns1|ns2)$/.test(p)) body = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: p.split('/').pop() } }
  else if (/\/namespaces\/ns1\/deployments$/.test(p)) body = { items: [wl('Deployment')] }
  else if (/\/namespaces\/ns1\/statefulsets$/.test(p)) body = { items: [wl('StatefulSet')] }
  else if (/\/namespaces\/ns2\/deployments$/.test(p)) body = { items: [wl('Deployment')] }
  else if (/\/namespaces\/ns2\/statefulsets$/.test(p)) body = { items: [wl('StatefulSet')] }
  else if (/\/(deployments|statefulsets|pods|services|ingresses|endpoints|persistentvolumeclaims|horizontalpodautoscalers|jobs|cronjobs|events|namespaces)$/.test(p)) body = EMPTY
  else return new Response(JSON.stringify({ kind: 'Status', message: `mock 404 ${p}`, code: 404 }), { status: 404 })
  return new Response(JSON.stringify(body), { status: 200 })
}

const { buildInsightTools } = await import('./insight.js')
const tools = buildInsightTools({ value: 'probe' })
const out = (/** @type {any} */ r) => String(r.content[0].text)

test('Secret diff 抹除 data/stringData/last-applied 注解内嵌现值,ConfigMap 对照照常回显', async () => {
  const yaml1 = [
    'apiVersion: v1', 'kind: Secret', 'metadata:', '  name: db', '  namespace: t',
    '  annotations:', `    kubectl.kubernetes.io/last-applied-configuration: '{"kind":"Secret","data":{"password":"${NEWINPUT}"}}'`,
    '    owner: me', 'type: Opaque', `data:`, `  password: ${NEWINPUT}`, 'stringData:', '  extra: strdata_topsecret_xyz',
  ].join('\n')
  const r1 = out(await tools.diff_yaml.execute('t', { yaml: yaml1 }, undefined))
  for (const marker of [SECRET_LEAK_A, SECRET_LEAK_B, 'Q0xVU1RFUl9EQVRB', NEWINPUT, 'strdata_topsecret_xyz']) {
    assert.ok(!r1.includes(marker), `现值/新值不外泄: ${marker}`)
  }
  assert.ok(r1.includes('metadata.annotations'), '注解差异路径保留(存在性可用)')
  const r2 = out(await tools.diff_yaml.execute('t', {
    yaml: ['apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: cm', '  namespace: t', '  annotations:', "    kubectl.kubernetes.io/last-applied-configuration: 'NEW_CM_ANNOTATION_VALUE'", 'data:', '  app: new-value'].join('\n'),
  }, undefined))
  assert.ok(r2.includes('OLD_CM_ANNOTATION_VALUE') && r2.includes('NEW_CM_ANNOTATION_VALUE'), '非 Secret 不受抹除影响')
})

test('diagnose 事件按严格 kind 归属:同名跨 kind 事件不得借兜底挂上', async () => {
  const d1 = JSON.parse(out(await tools.diagnose.execute('t', { ns: 'ns1' }, undefined)))
  const ss1 = /** @type {any} */ (d1.anomalies.find((/** @type {any} */ a) => a.kind === 'statefulset'))
  assert.ok(ss1, 'ns1 StatefulSet 异常在场')
  assert.ok(!String(ss1.why).includes(DEP_ONLY_MARK), 'SS 不得挂同名 Deployment 的事件(F35-P3 张冠李戴)')
  const d2 = JSON.parse(out(await tools.diagnose.execute('t', { ns: 'ns2' }, undefined)))
  const dep2 = /** @type {any} */ (d2.anomalies.find((/** @type {any} */ a) => a.kind === 'deployment'))
  const ss2 = /** @type {any} */ (d2.anomalies.find((/** @type {any} */ a) => a.kind === 'statefulset'))
  assert.ok(ss2 && String(ss2.why).includes(SS_ONLY_MARK), 'SS 严格命中自己的事件')
  assert.ok(dep2 && !String(dep2.why).includes(SS_ONLY_MARK), 'Deployment 不得挂同名 SS 的事件')
})

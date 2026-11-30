// assertClusterPath 回归测试：R2 复审（FeatureAuditR2）攻击判定表逐条固化为
// 测试用例——白名单被 WHATWG 点段规整 + undici 的 %2e 解码/反斜杠归一实测绕过过
// 两轮，任何"简化"这段检查的改动必须先过这里。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assertClusterPath, writeSignal } from './k8s.js'

const REJECT = [
  // 点段逃出 /clusters/{c}/ 代理前缀（R1 修的就是这组）
  '/clusters/prod/../../config',
  '/api/../config',
  '/apis/../exec',
  '/api/./v1',
  '/api//v1',
  '/apis/x/../secrets',
  // 非 API 前缀
  '/config',
  '/exec',
  '/plugins',
  'api/v1',
  '/apiv1',
  '/apisx/v1',
  '/helmx',
  // 编码绕过（R2 判定表 #3-#6：fetch 发送时先解 %xx、把 \ 当 /）
  '/api/%2e%2e/config',
  '/api/%2E%2E/exec',
  '/api/..%2fconfig',
  '/api\\..\\config',
  '/api/%2e/v1',
  // 归一化后才违规（原始串看着合法）
  '/api/v1/namespaces/default/pods/..%2F..%2Fsecrets',
  // F7-P1:WHATWG URL 解析静默删除 TAB/LF/CR——拼回 secrets 段,旧表全漏
  '/api/v1/namespaces/prod/secre\nts',
  '/api/v1/namespaces/prod/sec\trets',
  '/api/v1/namespaces/prod/secre\r\ns',
  '/api/v1/namespaces/prod/secrets\x00',
  '/api/v1/namespaces/prod/secret s',
  // F8-P1:WHATWG 丢弃 # 后片段——`secrets#x` 分段不命中、上线路是 secrets 集合
  '/api/v1/namespaces/prod/secrets#x',
  '/api/v1/namespaces/prod/secre\nts#x',
]

const ALLOW = [
  '/api',
  '/api/v1',
  '/api/v1/namespaces/default/pods',
  '/apis/apps/v1/namespaces/default/deployments',
  '/apis/apiextensions.k8s.io/v1/customresourcedefinitions',
  '/helm/releases',
  '/helm/repos',
  '/api/v1/namespaces/default/pods/nginx-1.labels尾.',
  // query 里允许编码（只约束路径段）
  '/api/v1/pods?labelSelector=app%3Dweb',
  '/apis/apps/v1/deployments?fieldSelector=metadata.name%3Dweb',
]

test('assertClusterPath 拒绝全部攻击判定表变体', () => {
  for (const p of REJECT) {
    assert.throws(() => assertClusterPath(p), /apiPath/, `应拒绝: ${p}`)
  }
})

test('assertClusterPath 放行合法 k8s/helm 透传路径', () => {
  for (const p of ALLOW) {
    assert.doesNotThrow(() => assertClusterPath(p), `应放行: ${p}`)
  }
})

// F41-6 回归闸：写动作单发的自持超时夹逼。未修现场：黑洞后端下 Eviction POST/
// cordon PATCH 挂到 undici 分钟级 timeout，写副作用已落服务端而客户端数十分钟
// 不可见，唯一出口人工「停止」。删 writeSignal 的 AbortSignal.timeout 本闸挂死转红。
test('writeSignal: 无用户信号也在预算处 abort;用户信号即刻穿透', async () => {
  const s = writeSignal(undefined, 120)
  const t0 = Date.now()
  await assert.rejects(
    () =>
      new Promise((_, rej) => {
        s.addEventListener('abort', () => rej(s.reason))
        setTimeout(() => rej(new Error('夹逼丢失：预算内未 abort')), 2000)
      }),
  )
  const dt = Date.now() - t0
  assert.ok(dt >= 100 && dt < 1500, `单拍夹逼失效?dt=${dt}ms`)
  const c = new AbortController()
  const s2 = writeSignal(c.signal, 30_000)
  c.abort()
  assert.equal(s2.aborted, true, '用户取消必须立刻穿透（30s 预算不得拖住停止键）')
})

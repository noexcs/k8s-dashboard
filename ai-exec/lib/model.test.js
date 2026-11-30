// @ts-check
/**
 * models.json 生成输入契约（F1 自由轮两条 P1 的回归钉）：
 * 发行镜像 env 网关默认为空，设置页单网关是首次部署的唯一配置入口——
 * 闸门读 env 底座而取值读覆盖时，配好也永远进不了 models.json（AI 全体不可用）；
 * 覆盖为空串（显式留空语义）时写出 baseUrl:"" 触发 pi schema minLength:1，
 * 整份 models.json 校验失败连坐全部 provider。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataDir = mkdtempSync(join(tmpdir(), 'kcts-model-'))
process.env.PI_DATA_DIR = dataDir
const { writeOverrides } = await import('./overrides.js')
const { providerSpecs } = await import('./model.js')

test('env 底座为空时，设置页网关覆盖必须进 providerSpecs（曾闸门只看 env 恒跳过）', () => {
  const r = writeOverrides({ llmGatewayBase: 'https://gw.example.com/v1', llmApiKey: 'sk-x', llmModel: 'MyModel-7B' })
  assert.equal(r.ok, true)
  const specs = providerSpecs()
  const envSpec = specs.find((s) => s.name === 'env 网关')
  assert.ok(envSpec, '单网关覆盖生成了 env 底座 provider')
  assert.equal(envSpec?.baseUrl, 'https://gw.example.com/v1')
  assert.deepEqual(envSpec?.models.map((m) => m.id), ['MyModel-7B'])
})

test('网关覆盖为空串（显式留空）不得产出空 baseUrl 的 provider（pi schema minLength:1 连坐全员）', () => {
  assert.equal(writeOverrides({ llmGatewayBase: '' }).ok, true)
  for (const s of providerSpecs()) assert.notEqual(s.baseUrl, '', 'providers 表里出现 baseUrl:"" 会让整份 models.json 校验失败')
})

test('provider 列表照常进 specs，且无 baseUrl 的条目被滤除（脏盘数据防御）', () => {
  assert.equal(writeOverrides({ llmProviders: [
    { id: 'p1', name: 'P1', baseUrl: 'https://a.example.com', api: 'openai-completions', apiKey: '', models: [{ id: 'm1' }] },
  ] }).ok, true)
  // 空 baseUrl 条目 writeOverrides 校验层就拒（validateProvider），这里绕校验直注脏盘数据，
  // 验 providerSpecs 自身的读取侧过滤（配置盘可能被旧版本/手改写成这样）
  const file = join(dataDir, 'config-override.json')
  const o = JSON.parse(readFileSync(file, 'utf8'))
  o.llmProviders.push({ id: 'p2', name: 'P2', baseUrl: '', api: 'openai-completions', apiKey: '', models: [] })
  writeFileSync(file, JSON.stringify(o))
  const ids = providerSpecs().map((s) => s.name)
  assert.ok(ids.includes('P1'))
  assert.ok(!ids.includes('P2'))
})

// F41-4 静态闸：模型运行时缓存的拒绝必须清零自愈（insight.js「部分失败不缓存为
// 已完成」同口径）。行为级需真起 pi ModelRuntime（外部依赖、非确定性），
// 退而静态钉两处守卫在场——删任一处，计数 <2 即红。
test('F41-4: modelRuntime/refreshLlmRuntime 两处均有拒绝清零守卫', () => {
  const src = readFileSync(new URL('./model.js', import.meta.url), 'utf8')
  const n = (src.match(/if \(runtimePromise === p\) runtimePromise = null/g) ?? []).length
  assert.equal(n, 2, `拒绝清零守卫出现 ${n} 处，应为 2（modelRuntime/refreshLlmRuntime）`)
})

// SessionRegistry 容量闸回归（F27-P1）：插入侧逐出永不许选中刚插入、已交给
// 调用方的那条——自逐出=把 dispose 过的会话 return 出去，run 静默空转、abort
// 失效。F26-P3 的 while 重写与 54de2c8 的插入侧闸都踩过这里，固化钉死。
// 只测容量闸的纯账目逻辑（records/_put/_evictIfFull），不构造真 AgentSession。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionRegistry, readMeta, writeMeta, boundCluster } from './sessions.js'
import { config } from './config.js'

/** 假记录：只需 isStreaming / dispose / lastActivity 三个闸读得的字段（形状不符
 * SessionRecord 的 AgentSession 类型,测试直连闸逻辑,统一按 any 注入） */
let seq = 0
/** @param {boolean} streaming @returns {any} */
function mk(streaming) {
  const id = `s${seq++}`
  const rec = {
    id,
    lastActivity: Date.now(),
    session: {
      isStreaming: streaming,
      disposed: false,
      dispose() {
        this.disposed = true
      },
    },
  }
  return rec
}

test('F27-P1 全 busy 时插入新会话：不自逐出，新会话存活且未 dispose（软超限）', () => {
  const reg = new SessionRegistry()
  const max = config.maxActiveSessions
  for (let i = 0; i < max; i++) {
    const r = mk(true)
    reg.records.set(r.id, r)
  }
  const fresh = mk(false)
  reg._put(fresh)
  assert.equal(reg.records.has(fresh.id), true, '新会话必须留在注册表（abort/peek 依赖）')
  assert.equal(fresh.session.disposed, false, '新会话不得被 dispose')
  assert.equal(reg.records.size, max + 1, '全 busy 允许软超限一条')
  for (const r of reg.records.values()) assert.equal(/** @type {any} */ (r).session.disposed, false)
})

test('并发风暴越限后恢复空闲：循环缩回 ≤max，victim 为最旧 idle', () => {
  const reg = new SessionRegistry()
  const max = config.maxActiveSessions
  const recs = []
  for (let i = 0; i < max + 2; i++) recs.push(mk(false))
  recs.forEach((r, i) => {
    r.lastActivity = 1000 + i
    reg.records.set(r.id, r)
  })
  reg._evictIfFull()
  assert.equal(reg.records.size, max, '超限必须循环缩回到上限')
  assert.equal(recs[0].session.disposed, true, '最旧 idle 先逐出')
  assert.equal(recs[1].session.disposed, true, '次旧 idle 第二个逐出')
  assert.equal(recs[recs.length - 1].session.disposed, false, '最新一条不动')
})

test('插入侧逐出选最旧的旧 idle，而不是新插入的更“旧”缺省', () => {
  const reg = new SessionRegistry()
  const max = config.maxActiveSessions
  const olds = []
  for (let i = 0; i < max; i++) {
    const r = mk(false)
    r.lastActivity = 1000 + i
    reg.records.set(r.id, r)
    olds.push(r)
  }
  const fresh = mk(false)
  fresh.lastActivity = 999 // 故意比所有旧记录都旧：LRU 若盲选会咬中新会话
  reg._put(fresh)
  assert.equal(olds[0].session.disposed, true, '逐出的是最旧旧记录')
  assert.equal(fresh.session.disposed, false, '新插入的永不被逐出')
  assert.equal(reg.records.size, max)
})

// F41-2 回归闸：boundCluster 三态+内存权威回落。未修现场：readMeta 把 EACCES/EMFILE
// 等瞬时读故障与真坏档同判 undefined → server 闸 403「元数据损坏」，常驻会话
// （registry.clusterRef 才是权威绑定）被谎报损坏，且闸在 acquire 前，永无自愈机会。
test('boundCluster: 好档用盘值;缺档 null;坏档先回落内存绑定;两头皆无才 undefined', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kcts-bound-'))
  const orig = config.metaDir
  config.metaDir = dir
  try {
    const reg = {
      peek: (/** @type {string} */ id) => (id === 's1' ? { clusterRef: { value: 'c-mem' } } : undefined),
    }
    writeMeta('s0', 'c-disk')
    assert.equal(boundCluster('s0', reg), 'c-disk', '好档以盘为准')
    assert.equal(boundCluster('brand-new', reg), null, '缺档=新会话语义不变')
    writeFileSync(join(dir, 's1.json'), '{trunc')
    assert.equal(boundCluster('s1', reg), 'c-mem', '坏档+内存有记录=回落权威绑定，不再谎报损坏')
    writeFileSync(join(dir, 's2.json'), '{trunc')
    assert.equal(boundCluster('s2', reg), undefined, '坏档+内存也无记录=维持 fail-closed')
  } finally {
    config.metaDir = orig
    rmSync(dir, { recursive: true, force: true })
  }
})

// F40-P2 回归闸：侧车 meta 三态 + 原子写。未修现场：writeMeta 裸 writeFileSync
// 以 'w' 打开先截断，满盘/进程崩留 0 字节档；readMeta 把坏档 catch 成 null=「没绑集群」，
// server.js 两道换集群 403 闸（判据 bound && bound !== cluster）整体短路——
// 带 sessionId 的换集群请求静默改绑，挂起审批卡「批旧集群、写新集群、审计记新集群」，
// 原卡还从此 403 无法裁决。判据：缺档 null 与坏档 undefined 必须可分（闸 fail-closed
// 靠这层区分）；写侧 tmp+rename，目标档永不可见半截。
test('meta 三态:缺档 null/坏档 undefined/好档 cluster;tmp+rename 不留截断窗口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kcts-meta-f40-'))
  const orig = config.metaDir
  config.metaDir = dir
  try {
    assert.equal(readMeta('absent'), null, '缺档=null(新会话,闸放行)')
    writeMeta('s1', 'c1')
    assert.equal(readMeta('s1'), 'c1')
    writeMeta('s1', 'c2')
    assert.equal(readMeta('s1'), 'c2', '改绑走全量 rename')
    assert.deepEqual(readdirSync(dir).filter(f => f.includes('.tmp-')), [], '不留 tmp 残档')
    writeFileSync(join(dir, 's2.json'), '') // 崩溃留下的 0 字节半截档
    assert.equal(readMeta('s2'), undefined, '坏档≠缺档:必须可分,否则集群闸静默解除')
    writeFileSync(join(dir, 's3.json'), '{"clu') // 半截 JSON
    assert.equal(readMeta('s3'), undefined)
  } finally {
    config.metaDir = orig
    rmSync(dir, { recursive: true, force: true })
  }
})

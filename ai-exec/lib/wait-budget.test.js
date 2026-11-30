// @ts-check
/**
 * F36-P3 回归：wait_rollout 采样 sleep 必须夹逼剩余额度。
 * 未修现场：cap 下限 10s 档下 3s/8s 固定 sleep 档不看剩余额度，末拍睡越预算
 * （真实桩后端实测 cap=10 要 12022ms 才收口，8s 档最坏 +8s，waitedSec/hint
 * 随之失真）。真实时长测试在 node --test 并发下不稳（ECONNREFUSED 尾流），
 * 故闸落为静态断言：clamp 表达式在场 + 同型修法两处（wait_rollout/drain）
 * 实现一致——回归删夹逼即红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('F36-P3:wait_rollout 采样 sleep 带剩余额度夹逼（回归删夹逼即红）', () => {
  const deploy = readFileSync(new URL('./tools-deploy.js', import.meta.url), 'utf8')
  const m = deploy.match(/await sleep\((ticks < 10 \? 3000 : 8000), signal\)/)
  assert.ok(!m, 'wait_rollout 采样 sleep 回到裸档位——末拍睡越预算（timeoutSec=10 实测 12022ms 收口，F36-P3）')
  assert.ok(/Math\.min\(ticks < 10 \? 3000 : 8000, Math\.max\(0, cap \* 1000 - \(Date\.now\(\) - started\)\)\)/.test(deploy),
    'wait_rollout 采样 sleep 缺「档位 vs 剩余额度」夹逼')
  // 同族第二处：drain 轮询档早已夹逼，两处不许漂移
  const nodes = readFileSync(new URL('./nodes.js', import.meta.url), 'utf8')
  assert.ok(/Math\.min\(500, Math\.max\(50, deadline - Date\.now\(\)\)\)/.test(nodes),
    'drain 轮询 sleep 夹逼被删——与 wait_rollout 同型修法必须同批在场')
})

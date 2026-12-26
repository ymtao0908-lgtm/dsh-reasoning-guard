// 用真实数据防误杀：这 6 段是 2026-10 某几个长会话里模型真实的思考原文
// （从 session.v4.jsonl 的 reasoning-delta 里抠出来的，3000~11681 字）。
// 判据可以漏，但绝不能把这样的正常思考掐掉 —— 这条测试就是那道线。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { DEFAULT_CONFIG, ReasoningGuard } from '../lib/index.js'

const samples = JSON.parse(
  fs.readFileSync(new URL('./fixtures/real-thinking.json', import.meta.url), 'utf8'),
)

test('真实思考样本：按流式增量喂进去，一条都不该命中', () => {
  assert.ok(samples.length >= 5, '样本至少要 5 段')
  for (const [i, sample] of samples.entries()) {
    const guard = new ReasoningGuard({ ...DEFAULT_CONFIG }, { provider: 'real', model: `sample-${i}` })
    // 增量大小按 3 字、17 字、61 字轮着来，模拟真实 delta 边界
    const sizes = [3, 17, 61]
    let at = 0
    let k = 0
    while (at < sample.length) {
      const step = sizes[k % sizes.length]
      const piece = sample.slice(at, at + step)
      guard.observe({ type: 'reasoning-delta', index: 0, text: piece })
      assert.equal(guard.trip, null, `第 ${i} 段样本在 ${at + piece.length} 字处被误杀（${guard.trip?.detail}）`)
      assert.equal(guard.muted, false, `第 ${i} 段样本在 ${at + piece.length} 字处思考被静音`)
      at += piece.length
      k += 1
    }
  }
})

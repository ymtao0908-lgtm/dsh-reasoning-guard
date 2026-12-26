// guardStream 层：乱码闸真的会在流上掐断，且用的是宿主认得、会重发的码。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, guardStream } from '../lib/index.js'

const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, ...over })

const BAD = `ing说</think>The注意收The,TheThe，用户通知是缴待是 \ufffd

是The方花

要-b_a是而 是 is says   

_

 受 يتم_[待

_correct_report...订_reg县.__

</think>大白。

</think>_wait was\ufffd_m>

 isendatt</think>_wait是__

[<  
aying[

[ 受_wait发生了さん care.待待

待在待_old待

手机?

的请ট_res告诉... being就读待_m

是要_wait。_nowaire [...]

_wait待我来_wait

치送待ア tell...)[等待待该HE</think>_waitarrant.

_cp_adjust)。

_wait (___情_attention_stats待的通知待wait_wait!

\ufffd   
_>

[诊_____牌*******`

const GOOD = `先给结论：这三条都得改。

第一条，池成员按吊销表摘掉 2 个。第二条，顺序从 good_pool.json 派生，不再手工维护。
第三条，drift_of 跑完应该是 0，不是 2。

为什么第一条要动：\`wb_check.pool_step\` 每天都会把已吊销的号重新塞回池子里，
而 guard 的基准是 12 个成员的快照 —— 两边互删，谁后跑谁赢。

为什么第二条要动：手工维护的 order 在上次改配置时已经漂了一次，
那次漂移没人发现，直到面板显示 4/8 才发现数不对。`

function fakeStream(chunks) {
  let i = 0
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (i < chunks.length) return { done: false, value: chunks[i++] }
          return { done: true, value: undefined }
        },
        async return() {
          return { done: true, value: undefined }
        },
      }
    },
  }
}

async function drain(stream) {
  const out = []
  for await (const c of stream) out.push(c)
  return out
}

test('guardStream：乱码流被掐断，终结块是 TIMEOUT，且之后的正文全部被吞', async () => {
  const chunks = []
  for (let at = 0; at < BAD.length; at += 9) {
    chunks.push({ type: 'text-delta', index: 0, text: BAD.slice(at, at + 9) })
  }
  const out = await drain(guardStream(fakeStream(chunks), cfg()))
  const finish = out.find((c) => c.type === 'finish')
  assert.ok(finish, '没有终结块 —— 流被无声截断了')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'TIMEOUT', '掐断码必须是宿主会重发的那个')

  const text = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.ok(text.length < BAD.length, '乱码一个字都没拦')
  assert.ok(text.length <= 400, `放行了 ${text.length} 字，太多`)
})

test('guardStream：正常流一个字节都不改、不插终结块', async () => {
  const chunks = []
  for (let at = 0; at < GOOD.length; at += 17) {
    chunks.push({ type: 'text-delta', index: 0, text: GOOD.slice(at, at + 17) })
  }
  const out = await drain(guardStream(fakeStream(chunks), cfg()))
  assert.equal(out.filter((c) => c.type === 'finish').length, 0, '正常流被插了终结块')
  assert.equal(out.map((c) => c.text).join(''), GOOD, '正常流被改动了')
})

test('guardStream：degenerate=false 时只记不改', async () => {
  const chunks = []
  for (let at = 0; at < BAD.length; at += 9) {
    chunks.push({ type: 'text-delta', index: 0, text: BAD.slice(at, at + 9) })
  }
  const out = await drain(guardStream(fakeStream(chunks), cfg({ degenerate: false })))
  assert.equal(out.filter((c) => c.type === 'finish').length, 0)
  assert.equal(out.map((c) => c.text).join(''), BAD)
})

test('guardStream：审计行如实写 trip=degenerate', async () => {
  const chunks = []
  for (let at = 0; at < BAD.length; at += 9) {
    chunks.push({ type: 'text-delta', index: 0, text: BAD.slice(at, at + 9) })
  }
  const settled = []
  await drain(
    guardStream(fakeStream(chunks), cfg(), { onSettled: (info) => settled.push(info) }),
  )
  assert.equal(settled.length, 1, '审计只该落一行')
  assert.equal(settled[0].tripped, 'degenerate')
})

test('guardStream：思考被静音后，正文乱码墙照样要掐断（muted 不连坐正文）', async () => {
  const rep = '啊'.repeat(24)
  const chunks = []
  for (let i = 0; i < 12; i += 1) chunks.push({ type: 'reasoning-delta', text: rep })
  for (let at = 0; at < BAD.length; at += 9) {
    chunks.push({ type: 'text-delta', index: 0, text: BAD.slice(at, at + 9) })
  }
  const out = await drain(guardStream(fakeStream(chunks), cfg()))
  const finish = out.find((c) => c.type === 'finish')
  assert.ok(finish, '思考静音之后乱码闸哑火：流被无声放完')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'TIMEOUT')
  const text = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.ok(text.length < BAD.length, '乱码正文一个字都没拦')
  assert.ok(text.length <= 400, `放行了 ${text.length} 字，太多`)
})

// dsh-reasoning-guard 的单测：判据是否真的命中、误杀是否为零、掐流是否干净。
// 跑法：node --test test/      （node >= 20，本机 /d/nodejs/node.exe 是 24）

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  abortCodeFor,
  DEFAULT_CONFIG,
  LOOP_LONG_SEG,
  LOOP_LONG_TIMES,
  LOOP_SHORT_SEG,
  LOOP_SHORT_TIMES,
  LOOP_TINY_SEG,
  LOOP_TINY_TIMES,
  TRIP_CODE,
  ReasoningGuard,
  apply,
  detectTailRepeats,
  findTailRepeat,
  guardStream,
} from '../lib/index.js'

const cfg = (over = {}) => ({ ...DEFAULT_CONFIG, ...over })

// 一段真实的思考文风：有重复的句式、有列表、有数字，但没有原样复读。
const NORMAL_THINKING = `先看这个问题的边界。用户说的是「一直思考不出内容」，
这句话有两种读法：一种是模型在思考但界面没渲染，另一种是模型自己在打转。
两种读法对应的修法完全不同，所以要先分开。

第一步，查流式记录里有没有 reasoning 增量。
  - 有增量、文字还在变：那是在思考，只是迟迟不收尾。
  - 有增量、文字原地打转：那是复读。
  - 没有增量：那是挂了。

第二步，看这轮的工具调用。只有一次，读完两份文件之后就没了下文。
这说明模型不是被工具卡住的，是自己在想。

第三步，找钩子。宿主里唯一跨通道的瀑布是 llm/stream，
它包住每一次流式模型调用，重试和路由都在它外面。
所以把判据挂在它上面，一次就能护住所有 provider。

结论：判据搬过去，加一道空闲闸，加一道思考量闸。`

/** 造一条可控的假流：yield 完数组后按 hang 与否决定卡住还是结束。 */
function fakeStream(chunks, { hang = false, onReturn } = {}) {
  let i = 0
  let closed = false
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (closed) return { done: true, value: undefined }
          if (i < chunks.length) return { done: false, value: chunks[i++] }
          if (hang) return new Promise(() => {}) // 永不来
          return { done: true, value: undefined }
        },
        async return() {
          closed = true
          onReturn?.()
          return { done: true, value: undefined }
        },
      }
    },
  }
}

/** 造一条「一直吐、但每个增量都隔一会儿」的流：专门用来验证宽限期不会被无限续命。 */
function dripStream(makeChunk, { everyMs = 20, max = 400 } = {}) {
  let i = 0
  let closed = false
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (closed || i >= max) return new Promise(() => {}) // 到上限也当它永不结束
          i += 1
          await new Promise((r) => setTimeout(r, everyMs))
          if (closed) return { done: true, value: undefined }
          return { done: false, value: makeChunk() }
        },
        async return() {
          closed = true
          return { done: true, value: undefined }
        },
      }
    },
  }
}

const reasoning = (text) => ({ type: 'reasoning-delta', index: 0, text })
const body = (text) => ({ type: 'text-delta', index: 1, text })

async function drain(stream) {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

test('findTailRepeat：段长命中与不命中', () => {
  assert.equal(findTailRepeat('abcabcabc', 3, 3, 3), 3)
  assert.equal(findTailRepeat('abcabcabc', 3, 3, 4), 0) // 不够 4 遍
  assert.equal(findTailRepeat('abcdef', 2, 6, 2), 0) // 没复读
  // 段长要从上往下扫，直到落在真正的周期上
  const unit = 'abcdefghijklmnopqrstuvwxyz0123456789ABC'.slice(0, 37)
  assert.equal(findTailRepeat(unit.repeat(5), 8, 80, 5), 37)
  // 周期比 maxSeg 还长，就该老老实实返回 0（宁可漏，也不误杀）
  assert.equal(findTailRepeat(unit.repeat(2), 8, 20, 2), 0)
})

test('detectTailRepeats：三档都能抓到', () => {
  const long = '这是一段长度达到两百四十个字的思考片段，用来验证长段通道。'.repeat(1)
  const filled = long + '补'.repeat(Math.max(0, LOOP_LONG_SEG - long.length))
  assert.equal(filled.length, LOOP_LONG_SEG)
  assert.ok(detectTailRepeats(filled.repeat(LOOP_LONG_TIMES)) > 0, '长段复读应该命中')

  const short = '同一句话在这里反复出现'.slice(0, LOOP_SHORT_SEG)
  const padded = short + '补'.repeat(Math.max(0, LOOP_SHORT_SEG - short.length))
  assert.ok(detectTailRepeats(padded.repeat(LOOP_SHORT_TIMES)) > 0, '短段复读应该命中')

  const tiny = '反复四个字'.padEnd(LOOP_TINY_SEG, '字')
  assert.ok(detectTailRepeats(tiny.repeat(LOOP_TINY_TIMES)) > 0, '微段复读应该命中')
})

test('detectTailRepeats：正常长思考不误杀', () => {
  assert.equal(detectTailRepeats(NORMAL_THINKING), 0)
  // 列表 / 数字 / 相似句式堆在一起也不该命中
  const listy = Array.from({ length: 40 }, (_, i) => `第 ${i} 项检查：看日志、看时间、看返回码。`).join('\n')
  assert.equal(detectTailRepeats(listy), 0)
})

test('guardStream：正常流原样透传，一个字节都不改', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    reasoning('先想一下'),
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先想一下' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    body('答案'),
    { type: 'block-end', index: 1, block: { type: 'text', text: '答案' } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await drain(guardStream(fakeStream(chunks), cfg()))
  assert.deepEqual(out, chunks)
})

test('guardStream：复读 → 静音思考 → 宽限期到就掐断', async () => {
  const unit = '同一段话反复说，说到天荒地老也不停。'
  const chunks = Array.from({ length: 200 }, () => reasoning(unit))
  const trips = []
  const out = await drain(
    guardStream(fakeStream(chunks, { hang: true }), cfg({ graceMs: 80, idleMs: 5000 }), {
      onTrip: (info) => trips.push(info),
    }),
  )
  // 静音之后不应该再有 reasoning-delta 被放行
  const reasoningOut = out.filter((c) => c.type === 'reasoning-delta')
  assert.ok(reasoningOut.length < chunks.length, '命中后思考增量应被静音')
  // 最后一个块是终止块，且带稳定 code
  const last = out.at(-1)
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, TRIP_CODE)
  assert.match(last.reason.failure.message, /死循环|重复|掐断/)
  assert.ok(trips.some((t) => t.kind === 'repeat'), '应该记一笔 repeat')
})

test('guardStream：复读之后增量一直不断，宽限期也不能被无限续命', { timeout: 8000 }, async () => {
  // 真死循环恰恰是「增量不停、几毫秒一个」。如果每来一个增量就把宽限期重新计满，
  // 思考被静音了却永远不掐断 —— 用户看到转圈，token 还在烧。宽限从命中那一刻起算一次。
  const unit = '同一段话反复说，说到天荒地老也不停。'
  const startedAt = Date.now()
  const out = await drain(
    guardStream(
      dripStream(() => reasoning(unit), { everyMs: 20, max: 400 }),
      cfg({ graceMs: 250, idleMs: 600_000, firstChunkMs: 600_000 }),
    ),
  )
  const elapsed = Date.now() - startedAt
  const last = out.at(-1)
  assert.equal(last.type, 'finish', '增量不断也必须掐断')
  assert.equal(last.reason.failure.code, TRIP_CODE)
  // 命中（约第 12 个 48 字增量）之后最多等 graceMs 就要收尾，不该拖到几百个增量。
  assert.ok(elapsed < 4000, `应在宽限期附近收尾，实际拖了 ${elapsed}ms`)
})

test('guardStream：复读之后正文自己出来了 → 正常交付，不断流', async () => {
  const unit = '同一段话反复说。'.repeat(6) // 48 字，够短段通道
  const chunks = [
    ...Array.from({ length: 30 }, () => reasoning(unit)),
    body('好了，我想清楚了。'),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await drain(
    guardStream(fakeStream(chunks), cfg({ graceMs: 2000, idleMs: 2000 })),
  )
  assert.equal(out.at(-1).type, 'finish')
  assert.equal(out.at(-1).reason.kind, 'stop', '正文来了就不该被掐')
  assert.ok(out.some((c) => c.type === 'text-delta'), '正文要原样交付')
})

test('guardStream：一个 chunk 都不来 → 首包闸掐断（文案说「还没吐出第一个增量」）', async () => {
  const trips = []
  const returned = { called: false }
  const out = await drain(
    guardStream(fakeStream([], { hang: true, onReturn: () => { returned.called = true } }), cfg({ firstChunkMs: 60, idleMs: 600_000 }), {
      onTrip: (info) => trips.push(info),
    }),
  )
  assert.equal(out.at(-1).type, 'finish')
  // 首包没来 = 连接断了 = TIMEOUT，重试层认得这个码，会自动再发一次。
  assert.equal(out.at(-1).reason.failure.code, 'TIMEOUT')
  assert.match(out.at(-1).reason.failure.message, /还没吐出第一个增量/)
  assert.equal(trips[0].kind, 'idle')
  assert.equal(returned.called, true, '掐断时应该 return() 掉上游')
})

test('guardStream：吐过增量之后停住 → 中途停滞闸（不是首包闸）', async () => {
  const trips = []
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '想到了 527 个字左右' },
  ]
  const out = await drain(
    guardStream(fakeStream(chunks, { hang: true }), cfg({ firstChunkMs: 600_000, idleMs: 60, graceMs: 40 }), {
      onTrip: (info) => trips.push(info),
    }),
  )
  assert.equal(out.at(-1).type, 'finish')
  assert.match(out.at(-1).reason.failure.message, /没有吐任何增量/)
  assert.equal(trips[0].kind, 'idle')
})

// —— 2026-10-29 事故：停流闸写的错误码，重试层认不出来 ——————————————
//
// 现场：09:39–10:01 一共 6 次 trip=idle，全都是「下游一个 chunk 都不再来了」。
// 但 finish 里写的是 code='REASONING_LOOP'，而这个码不在任何一条
// retryableCodes 里（qoder 只认 EMPTY_RESPONSE/TIMEOUT/TRANSPORT，
// codearts 认 RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT/EMPTY_RESPONSE，
// 宿主默认是 EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT）。
// 于是 agent-loop 那句 `if (action?.kind !== 'retry') throw new LlmError(...)`
// 直接把整轮对话判死：本来一句「连接断了、自动重发」就能过去的抖动，
// 变成了用户眼前那条「本轮运行失败」。
//
// 「一个 chunk 都不再来了」本身就是 TIMEOUT，就该用重试层认得的码。
test('停流闸：错误码必须是重试层认得的 TIMEOUT，不能是 REASONING_LOOP', async () => {
  const out = await drain(
    guardStream(fakeStream([], { hang: true }), cfg({ firstChunkMs: 60, idleMs: 60 }), {}),
  )
  const last = out.at(-1)
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.kind, 'error')
  assert.equal(
    last.reason.failure.code,
    'TIMEOUT',
    `停流闸用的是 ${last.reason.failure.code}，重试层不认这个码，整轮会被判死`,
  )
})

test('停流闸：吐过增量之后停住，同样给 TIMEOUT', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '想到了 527 个字左右' },
  ]
  const out = await drain(
    guardStream(fakeStream(chunks, { hang: true }), cfg({ firstChunkMs: 600_000, idleMs: 60 }), {}),
  )
  assert.equal(out.at(-1).reason.failure.code, 'TIMEOUT')
})

// 反过来钉住：真正的思考死循环不是超时，重发同一份提示大概率还循环，
// 重试没意义，所以这两闸必须继续用 REASONING_LOOP，不许被上面改成 TIMEOUT。
test('复读闸：仍然用 REASONING_LOOP，不许被改成 TIMEOUT', async () => {
  const unit = '同一段话反复说，说到天荒地老也不停。'
  const chunks = Array.from({ length: 200 }, () => reasoning(unit))
  const out = await drain(
    guardStream(fakeStream(chunks, { hang: true }), cfg({ graceMs: 80, idleMs: 5000 }), {}),
  )
  assert.equal(out.at(-1).reason.failure.code, TRIP_CODE)
})

test('思考量闸：仍然用 REASONING_LOOP', async () => {
  const out = await drain(
    guardStream(
      fakeStream(Array.from({ length: 50 }, (_, i) => reasoning(`第${i}句正常的思考，不带重复。`)), { hang: true }),
      cfg({ maxReasoningChars: 200, graceMs: 60, idleMs: 5000 }),
    ),
  )
  assert.equal(out.at(-1).type, 'finish')
  assert.match(out.at(-1).reason.failure.message, /累计思考/)
  assert.equal(out.at(-1).reason.failure.code, TRIP_CODE)
})

test('guardStream：abort:false 只静音不断流', async () => {
  const unit = '同一段话反复说。'.repeat(6)
  const chunks = [
    ...Array.from({ length: 30 }, () => reasoning(unit)),
    body('正文'),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await drain(
    guardStream(fakeStream(chunks), cfg({ abort: false, graceMs: 40, idleMs: 5000 })),
  )
  assert.equal(out.at(-1).reason.kind, 'stop', 'abort:false 时绝不补错误终止块')
  assert.ok(out.some((c) => c.type === 'text-delta'))
})

test('guardStream：上游抛错要原样往上传，不能吞', async () => {
  const boom = new Error('upstream exploded')
  const stream = {
    [Symbol.asyncIterator]() {
      return { async next() { throw boom } }
    },
  }
  await assert.rejects(drain(guardStream(stream, cfg())), /upstream exploded/)
})

test('ReasoningGuard.explain：三种闸都说得出人话', () => {
  const g = new ReasoningGuard(cfg(), { provider: 'qoder-cn', model: 'DeepSeek-Flash' })
  g.observe(reasoning('x'.repeat(500)))
  g.tripOnce('repeat', '尾部同一段连续原样重复，段长 24 字')
  assert.match(g.explain('repeat'), /死循环/)
  assert.match(g.explain('idle'), /秒没有吐任何增量/)
})

test('apply：enabled:false 时什么都不注册', () => {
  const registered = []
  const ctx = {
    on: (...args) => registered.push(args),
    set: () => {},
    logger: { warn: () => {}, info: () => {} },
  }
  apply(ctx, { enabled: false })
  assert.equal(registered.length, 0)
})

test('apply：正常装上 llm/stream 监听器并暴露状态服务', () => {
  const registered = []
  const services = {}
  const ctx = {
    on: (event, listener, opts) => registered.push({ event, listener, opts }),
    set: (key, value) => { services[key] = value },
    logger: { warn: () => {}, info: () => {} },
  }
  apply(ctx, {})
  assert.equal(registered.length, 1)
  assert.equal(registered[0].event, 'llm/stream')
  assert.equal(registered[0].opts.global, true)
  assert.equal(typeof registered[0].listener, 'function')
  assert.equal(services.reasoningGuard.trips, 0)
})

test('guardStream：落幕时回调 onSettled（审计的事实来源）', async () => {
  const seen = []
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '一二三' },
    { type: 'reasoning-delta', index: 0, text: '四五六' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = []
  for await (const c of guardStream(fakeStream(chunks), cfg(), { onSettled: (i) => seen.push(i) })) out.push(c)
  assert.equal(out.length, 4, '正常流要逐块透传')
  assert.equal(seen.length, 1, '一次请求只落幕一次')
  assert.equal(seen[0].chunks, 4)
  assert.equal(seen[0].chars, 6)
  assert.equal(seen[0].tripped, null)
  assert.equal(typeof seen[0].ms, 'number')
  // 正常读完的形态：跑完了、截止时间一次都没到、因此不算超时。
  assert.equal(seen[0].completed, true)
  assert.equal(seen[0].deadlineFired, false)
  assert.equal(seen[0].timedOut, null)
})

test('guardStream：真的等到超时才回落幕，形态是 deadlineFired=true / timedOut=idle', async () => {
  const seen = []
  const out = await drain(
    guardStream(fakeStream([], { hang: true }), cfg({ firstChunkMs: 60, idleMs: 600_000 }), {
      onSettled: (i) => seen.push(i),
    }),
  )
  assert.equal(out.at(-1).reason.failure.code, 'TIMEOUT')
  assert.equal(seen.length, 1)
  // 停流闸不属于 repeat/size 任何一条，tripOnce() 从头到尾没被调过，
  // 所以 tripped 一定是 null —— 这一次掐断只能靠 timedOut 认出来。
  assert.equal(seen[0].tripped, null)
  assert.equal(seen[0].deadlineFired, true, 'TIMED_OUT 分支走过了')
  assert.equal(seen[0].completed, false)
  assert.equal(seen[0].timedOut, 'idle')
})

test('apply：真的掐断了，审计写 trip=idle，不能写 cancelled', async () => {
  // 这一条守的是 writeAudit 的第二档（timedOut ? 'trip=idle'）。
  // 上面那条 guardStream 测试只看 onSettled 的形态；把 timedOut 摘掉的话
  // 落幕形态仍然是 completed=false / 没 trip，审计就会把真掐断记成「撒手」。
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rg-idle-'))
  const file = join(dir, 'audit.log')
  const registered = []
  const ctx = {
    on: (event, listener, opts) => registered.push({ event, listener, opts }),
    set: () => {},
    logger: { warn: () => {} },
  }
  apply(ctx, { auditPath: file, firstChunkMs: 60, idleMs: 600_000 })
  const listener = registered[0].listener
  const returned = { called: false }
  const stream = listener({ provider: 'p-x', model: 'm-y' }, () =>
    fakeStream([], { hang: true, onReturn: () => { returned.called = true } }),
  )
  for await (const _ of stream) { /* 消费掉 */ }
  const text = readFileSync(file, 'utf8')
  rmSync(dir, { recursive: true, force: true })
  assert.equal(returned.called, true, '掐断之后要把上游关掉')
  assert.match(text, /trip=idle \| provider=p-x model=m-y/)
  assert.doesNotMatch(text, /cancelled/, '真到点了，不能记成撒手')
})

test('guardStream：消费者中途撒手 ≠ 掐断，落幕形态是 completed=false / timedOut=null', async () => {
  // 现场：用户打断、新消息把这一轮顶掉、上游抛错，都满足「没跑完」。
  // 以前 timedOut 就是从「没跑完且没 trip」反推出来的，于是这些全被记成 trip=idle，
  // 审计里的 trip 条数因此偏高（那 7 条只有 1964~224820ms，比阈值小两三个数量级）。
  const seen = []
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '想来想去' },
  ]
  // 阈值给得很大，保证不是超时；拿两块就自己停手。
  const iter = guardStream(fakeStream(chunks, { hang: true }), cfg({ firstChunkMs: 600_000, idleMs: 600_000 }), {
    onSettled: (i) => seen.push(i),
  })
  let got = 0
  for await (const _ of iter) {
    got += 1
    if (got === 2) break
  }
  assert.equal(seen.length, 1, '撒手也要落幕一次')
  assert.equal(seen[0].completed, false)
  assert.equal(seen[0].deadlineFired, false, '截止时间根本没到')
  assert.equal(seen[0].timedOut, null, '不许记成超时')
  assert.equal(seen[0].tripped, null)
})

test('apply：消费者中途撒手，审计写 cancelled，不写 trip=idle', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rg-cancel-'))
  const file = join(dir, 'audit.log')
  const registered = []
  const ctx = {
    on: (event, listener, opts) => registered.push({ event, listener, opts }),
    set: () => {},
    logger: { warn: () => {} },
  }
  apply(ctx, { auditPath: file, firstChunkMs: 600_000, idleMs: 600_000 })
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '想了一点点' },
  ]
  const listener = registered[0].listener
  const stream = listener({ provider: 'p-x', model: 'm-y' }, () => fakeStream(chunks, { hang: true }))
  let got = 0
  for await (const _ of stream) {
    got += 1
    if (got === 2) break
  }
  const text = readFileSync(file, 'utf8')
  rmSync(dir, { recursive: true, force: true })
  assert.match(text, /cancelled \| provider=p-x model=m-y/)
  assert.doesNotMatch(text, /trip=idle/, '中断不是掐断，不能记成 trip=idle')
})

test('apply：请求落幕写一行审计，能读出 provider/model/chunks', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rg-audit-'))
  const file = join(dir, 'audit.log')
  const registered = []
  const ctx = {
    on: (event, listener, opts) => registered.push({ event, listener, opts }),
    set: () => {},
    logger: { warn: () => {} },
  }
  apply(ctx, { auditPath: file })
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '想了一点点' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const listener = registered[0].listener
  const stream = listener({ provider: 'p-x', model: 'm-y' }, () => fakeStream(chunks))
  for await (const _ of stream) { /* 消费掉 */ }
  const text = readFileSync(file, 'utf8')
  rmSync(dir, { recursive: true, force: true })
  assert.match(text, /ok \| provider=p-x model=m-y/)
  assert.match(text, /chunks=3 reasoning=5/)
})

// —— 2026-10-31 事故：modlens-codearts 空心跳挂 52 分钟 ——————————————————
//
// 现场：一个 1.46M token 的会话切到 modlens-codearts 镜像路由后，上游一直有
// 增量在来（keep-alive / 空心跳），idle 闸被喂得永远走不完；复读和思考量闸
// 只看内容，而心跳没有内容 —— 三道闸全盲，52 分钟无人管，最后靠用户手动 abort。
// 更糟的是 abort 之后审计里连一行 cancelled 都没有：终结块交出去以后生成器
// 悬在 yield 上，finally 轮不到跑，落账和关上游一起失踪。
// 修法两步：加第四道「内容饥饿」闸（有增量但 N 毫秒没有任何内容字就掐）；
// 掐断分支把落账和关上游提到 yield 之前（settle-before-yield）。

test('饥饿闸：一直在发增量但没有一个内容字 → trip=starved + TIMEOUT', { timeout: 8000 }, async () => {
  const trips = []
  const seen = []
  const startedAt = Date.now()
  // 心跳 chunk：reasoning-guard 从没见过的类型，observe 只计数不置 body、不认内容
  const out = await drain(
    guardStream(
      dripStream(() => ({ type: 'ping', index: 0 }), { everyMs: 20, max: 400 }),
      cfg({ starvedMs: 300, firstChunkMs: 600_000, idleMs: 600_000 }),
      { onTrip: (info) => trips.push(info), onSettled: (info) => seen.push(info) },
    ),
  )
  const elapsed = Date.now() - startedAt
  const last = out.at(-1)
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.failure.code, 'TIMEOUT', '饥饿是链路层的病，要用重试层认得的码')
  assert.match(last.reason.failure.message, /没有内容/)
  assert.equal(trips[0].kind, 'starved')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].tripped, 'starved', '饥饿掐断以 tripped 认出，不是 timedOut')
  assert.equal(seen[0].deadlineFired, true)
  assert.equal(seen[0].timedOut, null)
  assert.ok(elapsed < 3000, `应在 starvedMs 附近收尾，实际拖了 ${elapsed}ms`)
})

test('饥饿闸：内容一直在来（哪怕慢）→ 不误杀', { timeout: 8000 }, async () => {
  // 每个增量隔 20ms、共 30 个（总时长 ~600ms > starvedMs=300）。
  // 饥饿闸若只看「距上一个增量多久」就会在这里误杀；它只认内容锚点。
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    ...Array.from({ length: 30 }, () => reasoning('一点点')),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const stream = (async function* () {
    for (const c of chunks) {
      await new Promise((r) => setTimeout(r, 20))
      yield c
    }
  })()
  const out = await drain(guardStream(stream, cfg({ starvedMs: 300, firstChunkMs: 600_000, idleMs: 600_000 })))
  assert.equal(out.at(-1).reason.kind, 'stop', '内容一直在来，不能被当饿死')
  assert.equal(out.length, chunks.length, '一个块都不许丢')
})

test('settle-before-yield：消费者拿到终结块就撒手，账也已经落了、上游也已经关了', { timeout: 8000 }, async () => {
  // 旧实现在这里必挂：终结块 yield 出去的那一瞬间，生成器悬在 yield 上，
  // finally（落账+关上游）要等消费者再拉一次或调 return() 才跑 —— 而宿主 abort
  // 恰恰什么都不做。手动拉到终结块就撒手，模拟的就是那个宿主。
  const seen = []
  const returned = { called: false }
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '想了一点点' },
  ]
  const iter = guardStream(
    fakeStream(chunks, { hang: true, onReturn: () => { returned.called = true } }),
    cfg({ firstChunkMs: 600_000, idleMs: 60, starvedMs: 886_000 }),
    { onSettled: (info) => seen.push(info) },
  )
  for (;;) {
    const { value, done } = await iter.next()
    if (done) break
    if (value && value.type === 'finish') {
      assert.equal(seen.length, 1, '终结块递到消费者手里的瞬间，onSettled 必须已经跑过')
      assert.equal(returned.called, true, '上游必须在 yield 之前就被 return() 掉')
      assert.equal(seen[0].tripped, null)
      assert.equal(seen[0].deadlineFired, true)
      assert.equal(seen[0].timedOut, 'idle')
      break // 模拟宿主 abort：拿到终结块就再也不拉了
    }
  }
  assert.equal(seen.length, 1)
})

test('starvedLimitRemaining：锚点语义（没 chunk→∞；无内容→从首 chunk；有内容→从最后内容）', () => {
  const g = new ReasoningGuard(cfg({ starvedMs: 1000 }), {})
  assert.equal(g.starvedLimitRemaining(), Infinity, '一个 chunk 都没来，首包闸管')
  g.observe({ type: 'ping' })
  const fromFirst = g.starvedLimitRemaining()
  assert.ok(fromFirst > 0 && fromFirst <= 1000, '无内容：从第一个 chunk 起算')
  g.observe(reasoning('真内容'))
  const fromContent = g.starvedLimitRemaining()
  assert.ok(fromContent > 900, '来了内容，锚点刷新到刚刚')
  // 空串不算内容：有的网关拿空串增量当心跳
  const g2 = new ReasoningGuard(cfg({ starvedMs: 1000 }), {})
  g2.observe(reasoning(''))
  assert.equal(g2.lastContentAt, 0, '空串增量不算内容')
  assert.equal(g2.isStarved(), false)
  // starvedMs=0 = 关闸
  const g3 = new ReasoningGuard(cfg({ starvedMs: 0 }), {})
  g3.observe({ type: 'ping' })
  assert.equal(g3.starvedLimitRemaining(), Infinity)
  assert.equal(g3.isStarved(), false)
})

test('abortCodeFor：idle 与 starved 都是 TIMEOUT，repeat/size 仍是 REASONING_LOOP', () => {
  assert.equal(abortCodeFor('idle'), 'TIMEOUT')
  assert.equal(abortCodeFor('starved'), 'TIMEOUT')
  assert.equal(abortCodeFor('repeat'), TRIP_CODE)
  assert.equal(abortCodeFor('size'), TRIP_CODE)
})

test('ReasoningGuard.explain：starved 也说得出人话', () => {
  const g = new ReasoningGuard(cfg(), { provider: 'modlens-codearts', model: 'deepseek-v4.1-flash-1017' })
  g.observe({ type: 'ping' })
  g.observe({ type: 'ping' })
  g.tripOnce('starved', '收到 2 个增量但一直没有任何内容')
  assert.match(g.explain('starved'), /没有内容/)
  assert.match(g.explain('starved'), /重试/)
})

test('apply：饿死掐断审计写 trip=starved，lim 里印出三段阈值', { timeout: 8000 }, async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'rg-starved-'))
  const file = join(dir, 'audit.log')
  const registered = []
  const ctx = {
    on: (event, listener, opts) => registered.push({ event, listener, opts }),
    set: () => {},
    logger: { warn: () => {} },
  }
  apply(ctx, { auditPath: file, starvedMs: 100, firstChunkMs: 600_000, idleMs: 600_000 })
  const listener = registered[0].listener
  const stream = listener({ provider: 'p-s', model: 'm-s' }, () =>
    dripStream(() => ({ type: 'ping' }), { everyMs: 20, max: 400 }),
  )
  for await (const _ of stream) { /* 消费到终结块为止 */ }
  const text = readFileSync(file, 'utf8')
  rmSync(dir, { recursive: true, force: true })
  assert.match(text, /trip=starved/)
  assert.match(text, /provider=p-s model=m-s/)
  assert.match(text, /lim=600000\/600000\/100/)
})

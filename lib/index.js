// dsh-reasoning-guard —— 跨通道的「思考死循环」止损。
//
// 现象
// ----
// 2026-10-29 早上，`qoder-cn/DeepSeek-Flash` 那一轮只发过一次工具调用，之后
// 思考一直在吐、正文一个字都没有，界面就那么转着，直到手动切模型才好。它不是
// 「算得慢」，是陷进去了 —— 而且没有任何一层会出来掐断它。
//
// 为什么修在宿主外面
// ------------------
// 本机对这件事唯一的防线写在 `D:\dsh\plugins\dsh-codearts-board\lib\adapter.js`
// （detectTailRepeats）：判据经过实测校准，但它注册在 codearts 自己的适配器上
// （`llm.registerAdapter([CODEARTS_PROVIDER], adapter)`），只护 codearts 一条通道。
// qoder / deepseek-account / workbuddy / trae 全在它之外，卡住时没人管。
//
// 承载所有通道的钩子只有一个：`llm/stream`。它是 waterfall，签名
// `(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>)`，每一次
// 流式模型调用都从这里过（重试、回放、路由也都在它外面）。所以把判据搬到这里，
// 就能一次护住所有 provider，而且不必碰 app.asar（「别让 DSH 崩了」是硬底线）。
//
// 五道闸
// ------
// 1. 原样复读：尾部同一段文字连续复读（判据与 codearts 同源，见下面的常量）。
// 2. 不动了：超过 idleMs 一个 chunk 都没来 —— 上游挂死 / 连接断了。
// 3. 内容饥饿：chunk 一直在来（把「不动了」那闸喂得死死的），但 starvedMs 里
//    没有一个思考或正文字 —— 2026-10-31 的 52 分钟僵尸流就是这条形状：
//    modlens-codearts 包装路由每几分钟滴一个空心跳，三道旧闸全部视而不见。
// 4. 思考量失控：累计思考字符数超过 maxReasoningChars。
// 5. 退化输出：正文退化成乱码墙（见 DEFAULT_CONFIG 的 degenerate 段）。
//    只看正文 text-delta，命中即静音正文并掐断（TIMEOUT，让宿主自动重发）。
//    它独立于思考通道：前四道闸把思考静音（muted）之后，正文仍要继续查。
//
// 触发之后怎么办
// --------------
// 默认不立刻砍：先把「思考增量」静音（界面上不再刷下去），然后给正文 graceMs
// 的宽限期 —— 很多循环是「想歪了但一会儿自己回正」，正文一出现就说明它是活的，
// 继续正常交付。宽限期到仍没有正文，才掐断这次请求，并补一个 `finish` 块说明
// 原因（reason.kind = 'error'，failure.code = 'REASONING_LOOP'）。这样你不会
// 再对着一个转圈的界面干等，而是拿到一句能看懂的话 + 一次重试的机会。
//
// 边界（每一条都对应一个踩过的坑）
// -------------------------------
// 1. 只碰 `reasoning-delta`（第五道闸另看 `text-delta`，且只在判为乱码后拦）。
//    其余块、工具调用（tool-call-delta）、块边界、usage 全部原样放行 ——
//    这不是内容过滤器。
// 2. 只在结束时补一个 `finish`（已知类型，装配器的 switch 认得）。不改 chunk
//    顺序、不插未知类型：BlockAssembler.push 落在 assertNever 上，多一种就抛。
// 3. 任何异常都退回原 chunk / 原流。这个插件坏掉不该让一轮对话断在它手里。
// 4. 不导出 Config：cordis 的 resolveConfig 会调 runtime.Config['~standard'].validate，
//    导出普通对象会 TypeError，整个 fiber 变 failed（dsh-dsml-guard 里记过这一笔）。
// 5. 掐流时对上游 `return()` 只是尽力而为：上游可能正卡在 fetch 上，不能等它。

import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { DEGENERATE_DEFAULTS, degenerationScore } from './garbage.js'

export { degenerationScore, degenerationSignals } from './garbage.js'

export const name = 'reasoning-guard'

const LOG_PREFIX = '[dsh-reasoning-guard]'

/** 掐断时写进 finish.failure.code 的稳定标识（按码路由，不要解析 message）。 */
export const TRIP_CODE = 'REASONING_LOOP'

/**
 * 审计行里的版本号。
 *
 * 存在的理由是一次真踩过的坑：这个插件改完到底有没有热加载，我全靠猜 ——
 * 看审计日志变化、看 lim= 变了没有，都能被「改的其实不是这一版」「进程跑的是
 * 旧代码」骗过去。把版本写进每一行，日志自己就能回答「现在跑的是哪一版」。
 * 改判据/码/阈值时顺手改它。
 */
const AUDIT_VERSION = '2026-12-26-degenerate-override'

// —— 判据常量：与 D:\dsh\plugins\dsh-codearts-board\lib\adapter.js:192 同源 ——
/** 长段复读：多久的段、连多少遍。 */
export const LOOP_LONG_SEG = 240
export const LOOP_LONG_TIMES = 3
/** 短段复读（一句话、一个短语）。 */
export const LOOP_SHORT_SEG = 24
export const LOOP_SHORT_TIMES = 12
export const LOOP_SHORT_MAX_SEG = 80
/** 微段复读（几个字）。 */
export const LOOP_TINY_SEG = 8
export const LOOP_TINY_TIMES = 20

/** 默认配置。任何一项都能在 profile 的 patch 里覆盖。 */
export const DEFAULT_CONFIG = {
  enabled: true,
  /** 原样复读检测。 */
  repeat: true,
  /**
   * 多久还没等到第一个 chunk 就当连接挂了（毫秒）。大上下文首包本来就慢，单独一档。
   *
   * ⚠️ 这个值（1100s）依据的是「请求发出 → 收到第一个 chunk」那个口径下的
   * 观测最大 366.2s（×3 ≈ 1099s）。**那个口径本机现在复现不了** ——
   * 会话记录里只有「流事件相对记录时刻」的偏移，没有请求真正发出的时刻，
   * `_reasoning_gap_calibration.py` 试过从这个字段反推，量出来全是 0（因为
   * 记录时刻是流**结束**的时候，不是开始）。所以这条按「已知值 + 待复核」处理，
   * 不当作测量结果引用。能复现的两个口径（2026-10-29 实测，都在 44k 条流上）：
   *   - `dt[0]`（block-start → 首个增量）：max 58.5s
   *   - 事件级（block-start.time → 首个 reasoning-chunks.time0）：max 16.3s
   * 定阈值时刻意取了最宽那个（366s）而不是能实测的两个 —— 因为峰值的成因
   * （大上下文预填充、排队等上游）在任何口径下都可能更慢，这一闸宁可晚动手，
   * 也不该砍正常请求。
   *
   * 它只是后备：qoder 自己有 STREAM_IDLE_TIMEOUT_MS、codearts 有 120s 流静默超时，
   * 那两层更早动手；这一闸护的是它们没覆盖到的通道，所以偏保守。
   * 下次要收紧它之前，先把 366s 那个口径做成能重跑的脚本。
   *
   * ⚠️ 2026-10-29 16:2x 修正：`_gap_probe/bounds.mjs` 修掉两个取样缺陷之后
   * （只扫 assistant/attempt 漏掉 99.8% 的流；锚点撞轮导致 86 分钟的假首包），
   * 全量 115,005 次请求重新算出首包 p100 = 672,671ms → ×3 = 2,019,000ms。
   * 之前的 1100s **低于这个下限**，会误杀首包特别慢的请求（大上下文预填充）。
   * 现取 2_019_000。
   */
  firstChunkMs: 2_019_000,
  /**
   * 已经开始吐了之后，多久一个增量都没有才算它不动了（毫秒）。
   *
   * 定值依据（2026-10-29 13:5x 用 `_reasoning_gap_calibration.py` 现量，
   * 最近 2 天 44 个会话、39,791 条思考流、19,512,391 个增量间隔；
   * 只算「前后都有文字」的增量之间，收尾块已排除）：
   *   p50=0ms / p90=3ms / p99=122ms / p99.9=1613ms / **观测最大 295155ms**
   * 观测最大值 ×3 = 885465ms → **向上取整**到 886s（886000ms）。
   * 别向下取整：885000 比 3 倍线差 465ms，看着「差不多」其实没达标。
   *
   * 为什么必须先量再定，以及为什么不能取更小（这段是血的教训）：
   * 上一版取 360s，看着比 295s 大就放心了 —— 但规矩是「至少 3 倍」。更要紧的是
   * 这里没有「正常慢」和「真断流」的分界带：>=30s 的 58 条长静默，**58 条之后都
   * 继续吐了带文字的增量**（最长那条 295s 之后又吐了 625 个）。也就是说这些长静默
   * 是「模型真的在想」或「排队等上游」，不是死了。用 360s 去砍，砍掉的是正常请求。
   *
   * 真正的止损交给另外两闸（复读 / 思考量）：那两个判的是「动的方式不对」，
   * 而不是「动得慢」。这一闸只兜「彻底没声音了」，阈值就该保守到几乎不误伤。
   */
  idleMs: 886_000,
  /**
   * 「还在发 chunk，但半天没有一个有内容的字」的饥饿闸（毫秒）。
   *
   * 2026-10-31 的事故画像：modlens-codearts 包装路由挂着 1.46M token 的上下文，
   * 上游每几分钟滴一个空心跳 —— idle 闸（886s 无增量）被喂得永远走不完，
   * 复读/思考量两闸又只看内容（根本没有内容），于是 52 分钟没人管。
   * 这闸判的是「动的**方式**不对」：心跳不算动，内容才算。
   *
   * 定值依据：健康流的增量间隔观测最大 295,155ms（27,304 条流，同 idleMs 的口径），
   * ×3 = 885,465ms → 取 886_000 与 idleMs 对齐。0 表示不启用。
   */
  starvedMs: 886_000,
  /** 静音思考后等正文的宽限期（毫秒）。 */
  graceMs: 45_000,
  /** 累计思考字符上限；0 表示不限。
   *
   * 2026-10-29 16:2x 用修好取样缺陷的 `bounds.mjs` 重算（115,005 次请求）：
   * 单次思考字数 p50=1158 / p90=7317 / p99=23222 / **p100=114,119**。
   * 原来的 120_000 只比观测最大值高 5% —— 看着「刚好够」，实际上是拿观测值
   * 当上限用，样本里再来一次稍长的就误杀。按规矩取 ×3 = 342,357。
   * 这一闸判的是「思考量失控」，不是「想得多」；放这么宽是因为真正的死循环
   * 会被复读闸先抓住（那是按形状判的），这里只兜「一路不复读但无限膨胀」的极端。
   */
  maxReasoningChars: 342_357,
  /** 长段通道每积累这么多字才扫一次（短/微通道每个增量都查）。 */
  longCheckEveryChars: 1024,
  /** false = 只静音思考、记日志，绝不断流（保守模式）。 */
  abort: true,
  /** 每次模型调用落幕时记一行审计（证明这层真的接上了，也留一份「想多久」的账）。 */
  audit: true,
  /** 审计文件；超过 2MB 就清空重写。 */
  auditPath: 'D:/dsh-workspace/_reasoning_guard_audit.log',
  /**
   * 第五道闸：退化输出（乱码墙）。
   *
   * 2026-12-11 的事故：workbuddy/glm-5.4 在同一会话连着两轮把整段回答吐成乱码
   * （1836 / 5709 字），`</think>` 当正文出现，假名/谚文/西里尔单字夹在中文里。
   * 上游已建档 zai-org/feedback#1637：glm-5.4 在长多轮工具调用历史下
   * reasoning/content 通道划分不稳定。判据见 `lib/garbage.js` 顶部。
   *
   * `true` = 判定之后静音正文并掐断（用 TIMEOUT，让宿主自动重发一次）；
   * `false` = 只记审计、不动流。
   */
  degenerate: true,
  ...DEGENERATE_DEFAULTS,
}

const TIMED_OUT = Symbol('timed-out')

/**
 * 在 `text` 的尾部找「同一段连着重放 `times` 遍」。
 * 段长从 maxSeg 往下试到 minSeg，命中返回段长，否则 0。
 * @param {string} text
 * @param {number} minSeg
 * @param {number} maxSeg
 * @param {number} times
 * @returns {number}
 */
export function findTailRepeat(text, minSeg, maxSeg, times) {
  if (typeof text !== 'string' || times < 2) return 0
  if (text.length < minSeg * times) return 0
  const upper = Math.min(maxSeg, Math.floor(text.length / times))
  for (let seg = upper; seg >= minSeg; seg -= 1) {
    const tail = text.slice(-seg * times)
    const candidate = tail.slice(0, seg)
    let same = true
    for (let i = 1; i < times; i += 1) {
      if (tail.slice(i * seg, (i + 1) * seg) !== candidate) {
        same = false
        break
      }
    }
    if (same) return seg
  }
  return 0
}

/**
 * 三档放宽的尾部复读检测（判据不变，只是段长范围不同）。
 * @param {string} text
 * @returns {number} 命中的段长，0 = 没命中
 */
export function detectTailRepeats(text) {
  const long = findTailRepeat(text, LOOP_LONG_SEG, 1200, LOOP_LONG_TIMES)
  if (long > 0) return long
  const short = findTailRepeat(text, LOOP_SHORT_SEG, LOOP_SHORT_MAX_SEG, LOOP_SHORT_TIMES)
  if (short > 0) return short
  return findTailRepeat(text, LOOP_TINY_SEG, LOOP_SHORT_SEG - 1, LOOP_TINY_TIMES)
}

/** 人类可读的秒数，只给日志和 finish 文案用。 */
function seconds(ms) {
  const s = Math.round(ms / 100) / 10
  return Number.isInteger(s) ? String(s) : s.toFixed(1)
}

/**
 * 一条流的状态机：累计思考文本、判断该不该止损、决定哪些 chunk 放行。
 */
export class ReasoningGuard {
  /**
   * @param {object} cfg 已合并默认值的配置
   * @param {{provider?: string, model?: string, purpose?: string}} label 日志用的标签
   */
  constructor(cfg, label = {}) {
    this.cfg = cfg
    this.label = label
    /** 累计的思考原文（只在检测需要时保留）。 */
    this.text = ''
    /** 累计的正文（第五道闸要看它）。与 this.text 分开：思考与回答是两回事。 */
    this.out = ''
    /** 正文上次扫描到的位置（每 checkEveryChars 字才重算一次分数）。 */
    this.degCursor = 0
    /** 最近一次退化判定的分数与类别，给 explain/审计用。 */
    this.deg = null
    /** 思考是否已静音。 */
    this.muted = false
    /** 命中的那条闸，null = 还没命中。 */
    this.trip = null
    /** 是否已经见过正文 / 工具调用（用来判断这轮还活不活）。 */
    this.body = false
    /** 长段通道上次扫到哪儿。 */
    this.longCursor = 0
    /** 一共收到多少个 chunk（用来区分「首包没来」和「中途停了」）。 */
    this.chunks = 0
    /** 第一个 chunk 到达的时刻；0 = 还没来过。饥饿闸从它起算。 */
    this.firstChunkAt = 0
    /** 最近一次见到有内容增量的时刻；0 = 至今一个内容字都没有。 */
    this.lastContentAt = 0
    /** 命中闸的时刻（宽限期从这一刻起算，不随后续增量重置）。 */
    this.trippedAt = 0
  }

  /** 「不动了」这一闸当前的时限：首包一档，中途一档。 */
  get idleLimit() {
    return Math.max(1, this.chunks === 0 ? this.cfg.firstChunkMs : this.cfg.idleMs)
  }

  /**
   * 下一次等 chunk 的时限。
   *
   * 命中复读之后不能「每来一个增量就把宽限期重新计满」—— 真死循环恰恰是
   * 增量不停、每几毫秒来一个，那样宽限期永远走不完，思考被静音了却永远不掐断
   * （用户看到的是转圈，token 还在烧）。所以宽限从**命中那一刻**起算一次，
   * 之后只减不增。
   */
  get deadlineMs() {
    if (this.trip !== null && !this.body) {
      const left = this.trippedAt === 0 ? 0 : this.trippedAt + this.cfg.graceMs - Date.now()
      return Math.max(1, left)
    }
    return this.idleLimit
  }

  /**
   * 内容饥饿闸还剩多少毫秒；Infinity = 这一闸现在不管事。
   *
   * 只在「有 chunk 在来」时才参与等待时长的计算：
   *  - 一个 chunk 都没来 → 首包闸（firstChunkMs）管，这里不掺和；
   *  - 至今没见过任何内容 → 从第一个 chunk 起算（卡住那轮的形状：一开始就在滴心跳）；
   *  - 见过内容后停了 → 从最后一次内容起算（正文都吐完了却不落 finish、光滴心跳，同杀）。
   * 心跳会把 idle 闸喂得永远走不完，所以这条必须单独按「内容时刻」算。
   */
  starvedLimitRemaining() {
    if (this.cfg.starvedMs <= 0) return Infinity
    if (this.chunks === 0) return Infinity
    const anchor = this.lastContentAt > 0 ? this.lastContentAt : this.firstChunkAt
    if (anchor === 0) return Infinity
    const left = anchor + this.cfg.starvedMs - Date.now()
    return left > 0 ? left : 0
  }

  /** 现在是不是「一直在动但没有内容」的饥饿状态。 */
  isStarved() {
    return this.chunks > 0 && this.starvedLimitRemaining() === 0
  }

  /**
   * 处理一个 chunk。
   * @param {any} chunk
   * @returns {any|null} 要放行的 chunk；null = 这个增量被静音掉
   */
  observe(chunk) {
    this.chunks += 1
    if (this.firstChunkAt === 0) this.firstChunkAt = Date.now()
    if (chunk === null || typeof chunk !== 'object') return chunk
    const type = chunk.type

    if (type === 'reasoning-delta' && typeof chunk.text === 'string') {
      // 空串增量不算内容（有的网关拿它当心跳）。
      if (chunk.text.length > 0) this.lastContentAt = Date.now()
      this.text += chunk.text
      if (this.text.length > 1_000_000) this.text = this.text.slice(-65536)
      if (!this.muted) this.checkTrips()
      return this.muted ? null : chunk
    }

    // 正文、工具调用、非思考块的开始，都算「这轮还活着」。
    if (type === 'text-delta' || type === 'tool-call-delta') {
      this.body = true
      this.lastContentAt = Date.now()
      if (type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
        this.out += chunk.text
        if (this.out.length > 400_000) {
          // 截断之后游标必须一起重置：否则 out.length - degCursor 变成负数，
          // 这一轮剩下的正文再也不会被检查（一个只在长回答里出现的哑火）。
          this.out = this.out.slice(-65536)
          this.degCursor = this.out.length
        }
        // 不看 muted：muted 只管「思考静音」，正文是另一条通道。
        // 曾经写成 `if (!this.muted) this.checkDegenerate()` —— 复读/思考量先命中
        // 把 muted 置真之后，正文再吐成乱码墙第五道闸也永不运行（哑火）。
        this.checkDegenerate()
        // 判定为乱码之后，后续正文一个字都不许再往界面上刷 —— 用户看到的那堵墙
        // 就是这么来的。已经流出去的前 200 字收不回来，但剩下的全部拦住。
        if (this.trip !== null && this.trip.kind === 'degenerate') return null
      }
    } else if (type === 'block-start' && typeof chunk.blockType === 'string' && chunk.blockType !== 'reasoning') {
      this.body = true
      this.lastContentAt = Date.now()
    }
    return chunk
  }

  /**
   * 第五道闸：正文是不是已经退化成乱码。
   *
   * 判的是「现在正在刷的东西已经不是语言了」，所以只看尾部窗口 —— 一段回答
   * 前面正常、后面崩掉，正该在这里被抓到。整段重算太贵，攒够 checkEveryChars
   * 才扫一次；窗口 <= 1200 字，一次扫描是常数级。
   */
  checkDegenerate() {
    if (this.cfg.degenerate !== true) return
    if (this.out.length < this.cfg.minChars) return
    if (this.out.length - this.degCursor < this.cfg.checkEveryChars) return
    this.degCursor = this.out.length
    const window = this.out.slice(-this.cfg.windowChars)
    let r
    try {
      r = degenerationScore(window)
    } catch {
      return // 判据自己出错，放行
    }
    // 两个条件同时成立才算：分数够高、且至少两类信号同时出现。
    // 只看分数会让「正常总结里有 2 个上游吞字」被判死（标定里真实发生过）。
    if (r.score < this.cfg.score || r.classes < 2) return
    this.deg = r
    this.tripOnce(
      'degenerate',
      `正文退化成乱码（${r.score} 分，${r.classes} 类信号：替换字符 ${r.signals.fffd}、孤立外文 ${r.signals.isoExotic}、思考标记泄漏 ${r.signals.thinkLeak}、分隔符长串 ${r.signals.sepRuns}）`,
    )
  }

  /** 跑一遍内容类闸（复读 / 思考量）。饥饿闸不在这里：它按时刻算，等待循环里判。 */
  checkTrips() {
    const cfg = this.cfg
    if (cfg.repeat && this.text.length >= LOOP_TINY_SEG * LOOP_TINY_TIMES) {
      // 短/微通道每个增量都查：开销上限 80×12 + 16×20 ≈ 1300 字比较，可忽略。
      const short = findTailRepeat(this.text, LOOP_SHORT_SEG, LOOP_SHORT_MAX_SEG, LOOP_SHORT_TIMES)
      if (short > 0) {
        this.tripOnce('repeat', `尾部同一段连续原样重复，段长 ${short} 字`)
        return
      }
      const tiny = findTailRepeat(this.text, LOOP_TINY_SEG, LOOP_SHORT_SEG - 1, LOOP_TINY_TIMES)
      if (tiny > 0) {
        this.tripOnce('repeat', `尾部同一段连续原样重复，段长 ${tiny} 字`)
        return
      }
      // 长段通道：扫一遍最多上千次切片比较，所以每积累 longCheckEveryChars 字才查一次。
      if (this.text.length - this.longCursor >= cfg.longCheckEveryChars) {
        this.longCursor = this.text.length
        const long = findTailRepeat(this.text, LOOP_LONG_SEG, 1200, LOOP_LONG_TIMES)
        if (long > 0) {
          this.tripOnce('repeat', `尾部同一段连续原样重复，段长 ${long} 字`)
          return
        }
      }
    }
    if (cfg.maxReasoningChars > 0 && this.text.length > cfg.maxReasoningChars) {
      this.tripOnce('size', `累计思考 ${this.text.length} 字，超过上限 ${cfg.maxReasoningChars} 字`)
    }
  }

  /** 记下第一次命中的闸，并把思考静音。 */
  tripOnce(kind, detail) {
    if (this.trip !== null) {
      // 退化闸（正文乱码墙）是唯一一道「命中即掐」的闸，必须能盖过先前命中的
      // 静音类闸（复读 / 思考量…）：思考静音之后正文才刚刚开始，若复读先命中
      // 就把 trip 占住，checkDegenerate 判出来了也会被这里挡掉、掐断条件
      // （trip.kind === 'degenerate'）永远不成立。同种 degenerate 重复命中不覆盖。
      if (kind !== 'degenerate' || this.trip.kind === 'degenerate') return
    }
    this.trip = { kind, detail, reported: false }
    this.muted = true
    this.trippedAt = Date.now()
  }

  /**
   * 生成一句给用户看的话（同时进日志）。
   * @param {'repeat'|'size'|'idle'|'starved'|'degenerate'} kind
   * @returns {string}
   */
  explain(kind) {
    const chars = this.text.length
    const limit = this.idleLimit
    const head = kind === 'idle'
      ? (this.chunks === 0
          ? `模型 ${seconds(limit)} 秒还没吐出第一个增量`
          : `模型 ${seconds(limit)} 秒没有吐任何增量`)
      : kind === 'starved'
        ? `模型 ${seconds(this.cfg.starvedMs)} 秒里一直在发没有内容的增量（收到 ${this.chunks} 个，没有一个思考或正文字）`
        : kind === 'degenerate'
          ? `模型输出退化成乱码（${this.trip !== null ? this.trip.detail : ''}）`
          : this.trip !== null
            ? `模型思考陷入死循环（${this.trip.detail}）`
            : '模型思考陷入死循环'
    const tail = kind === 'idle' && this.trip !== null
      ? `，静音思考后 ${seconds(this.cfg.graceMs)} 秒仍没有正文`
      : chars > 0
        ? `，累计思考 ${chars} 字`
        : ''
    // 两句话必须说两件事：停流/饿死/乱码是链路层或概率性的病、宿主会自己再发一次；
    // 死循环重发没用。
    const advice = kind === 'idle' || kind === 'starved' || kind === 'degenerate'
      ? '已断开这一次请求，宿主会自动重试；连续几次都这样就说明这条链路、这个 provider，或者这份上下文本身已经超出它能处理的范围了。'
      : '已掐断这一次请求 —— 重发大概率还会循环，换个模型或调低 reasoning effort。'
    return `${head}${tail}。${advice}`
  }
}

/** 超时就当它挂了：给 `iterator.next()` 套一个计时器。 */
async function nextWithDeadline(iterator, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms)
    timer.unref?.()
  })
  const pending = iterator.next()
  // 超时之后上游才抛错是常态（我们随后会 return() 掉它），别让它变成 unhandledRejection。
  pending.catch(() => {})
  try {
    return await Promise.race([pending, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** 掐流时对上游 return() 只是尽力而为，不能等一个卡在 fetch 上的迭代器。 */
async function closeQuietly(iterator) {
  try {
    const close = iterator?.return?.bind(iterator)
    if (close === undefined) return
    await Promise.race([
      Promise.resolve(close()).catch(() => {}),
      new Promise((resolve) => {
        const t = setTimeout(resolve, 2000)
        t.unref?.()
      }),
    ])
  } catch {
    // 关不掉就算了，这一轮对话已经结束了。
  }
}

/**
 * 补一个已知类型的终止块，让下游知道这一轮到此为止，以及为什么。
 * @param {string} message 给人看的话
 * @param {string} code 给重试层看的码（见下方的 abortCodeFor）
 */
function abortedFinish(message, code) {
  return { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
}

/**
 * 决定这次掐断该报哪个错误码 —— 这一步是 2026-10-29 事故的正解。
 *
 * 两件事必须分开：
 *  - **不动了**（首包没来 / 中途没了）= 连接层面的超时，本质就是 TIMEOUT。
 *    重发一次完全可能成功，所以必须用重试层认得的码，让它自动重发。
 *  - **思考死循环**（复读 / 思考量失控）= 模型本身在打转。同一份提示重发，
 *    大概率还循环，重试只是白烧一次配额，所以继续用 TRIP_CODE，让它停下来。
 *
 * 之前两件事都写 TRIP_CODE，而 TRIP_CODE 不在任何一条 retryableCodes 里
 * （qoder: EMPTY_RESPONSE/TIMEOUT/TRANSPORT；codearts: RATE_LIMIT/SERVER/
 * TIMEOUT/TRANSPORT/EMPTY_RESPONSE；宿主默认同上再加 RATE_LIMIT 一类），
 * 于是 agent-loop 的 `if (action?.kind !== 'retry') throw new LlmError(...)`
 * 把每一轮断流都判成了终止性失败 —— 网络抖一下就是「本轮运行失败」。
 *
 * 2026-10-31 加的 starved（内容饥饿）也归 TIMEOUT：它和 idle 一样是链路层的病
 * （上游接了请求但产不出内容），重试一次完全可能成功。代价要心里有数：如果饥饿
 * 的根因是上下文本身超了路由的处理能力（比如那轮 1.46M token），重试大概率还饿，
 * 每次最多再烧 starvedMs（≈15 分钟）——但这是有上界的等待，而且审计里每轮都留痕；
 * 比起直接判死，多给链路一次自愈的机会更划算。同一会话连续饿几次，就该压缩或重开，
 * 那是上下文的问题，不是网络的抖动。
 *
 * @param {'idle'|'starved'|'repeat'|'size'} kind
 * @returns {string}
 */
export function abortCodeFor(kind) {
  return kind === 'idle' || kind === 'starved' || kind === 'degenerate' ? 'TIMEOUT' : TRIP_CODE
}

/**
 * 包住下游 chunk 流。
 * @param {AsyncIterable<any>} downstream
 * @param {object} cfg
 * @param {{onTrip?: (info: object) => void, label?: object}} hooks
 */
export async function* guardStream(downstream, cfg, hooks = {}) {
  const guard = new ReasoningGuard(cfg, hooks.label ?? {})
  const startedAt = Date.now()
  let chunks = 0
  let iterator
  let completed = false
  // 「守卫真的动手了」和「流就这么结束了」必须分开记。
  //
  // 以前 timedOut 是从 `!completed && 没 trip` 反推出来的，那等于把「没跑完」
  // 一律当成「超时掐断」。于是用户按了中断、新消息顶掉这一轮、上游自己抛错，
  // 审计里统统落成 trip=idle —— 看上去像守卫掐了一次，实际一次都没掐。
  // 判据错的地方已经修好了，账本还在骗人，那下次再拿「trip 几条」当证据就全是假的：
  // 上一轮那 7 条 trip=idle 的时长是 1964/16711/16037/6666/224820/2147/9108ms，
  // 比 idleMs 和 firstChunkMs 小两三个数量级，全是被打断的，不是被掐断的。
  // 所以只在 TIMED_OUT 分支里把它置真，其余情况审计写 cancelled。
  let deadlineFired = false
  // 落账与关上游只做一次，两个出口共用：
  //   正常路径 —— finally 兜底（现在的行为）；
  //   掐断路径 —— 在 yield 终结块**之前**先做（见 TIMED_OUT 分支里的注释）。
  let settled = false
  const settleOnce = async () => {
    if (settled) return
    settled = true
    if (!completed) await closeQuietly(iterator)
    try {
      hooks.onSettled?.({
        chunks,
        chars: guard.text.length,
        completed,
        tripped: guard.trip === null ? null : guard.trip.kind,
        // 只有 TIMED_OUT 分支真的走过才算超时掐断。`!completed` 单独一项不能证明
        // 任何事 —— 用户中断、新消息顶掉、上游抛错都满足它。
        deadlineFired,
        timedOut: deadlineFired && guard.trip === null ? 'idle' : null,
        ms: Date.now() - startedAt,
        ...guard.label,
      })
    } catch {
      // 审计失败不影响对话。
    }
  }
  try {
    iterator = downstream[Symbol.asyncIterator]()
    for (;;) {
      // 等待时长取两闸的较小者：deadlineMs 管「没增量」，starvedLimitRemaining 管
      // 「有增量但没内容」。心跳会一直刷新后者的锚点吗？不会 —— 锚点只认内容。
      const waitMs = Math.max(1, Math.min(guard.deadlineMs, guard.starvedLimitRemaining()))
      const step = await nextWithDeadline(iterator, waitMs)

      if (step === TIMED_OUT) {
        // 饿死也是一种 trip：先记下（explain/onTrip/审计都靠它），再走统一的掐断流程。
        if (guard.trip === null && guard.isStarved()) {
          guard.tripOnce('starved', `收到 ${guard.chunks} 个增量但一直没有任何内容`)
        }
        const kind = guard.trip !== null ? guard.trip.kind : 'idle'
        const message = guard.explain(kind)
        try {
          hooks.onTrip?.({ kind, message, chars: guard.text.length, ...guard.label })
        } catch {
          // 日志失败不影响止损。
        }
        if (cfg.abort === false) continue
        deadlineFired = true
        // 先关上游、先落账，再把终结块交出去。顺序是拿血换来的：终结块一交出去，
        // 消费者可能已经撒手（宿主 abort 不调 .return()），生成器就永远悬在 yield
        // 上，finally 轮不到跑 —— 上游连接不关、审计行不落，
        // 2026-10-31 那两条 52 分钟的僵尸流就是这么失踪的。
        await settleOnce()
        yield abortedFinish(message, abortCodeFor(kind))
        return
      }

      if (step.done === true) {
        completed = true
        break
      }

      chunks += 1
      let out
      try {
        out = guard.observe(step.value)
      } catch {
        out = step.value // 自己出错就原样放行
      }
      if (out !== null && out !== undefined) yield out

      // 命中复读/思考量的那一刻就记一笔（不必等到超时）。
      if (guard.trip !== null && guard.trip.reported === false) {
        guard.trip.reported = true
        try {
          hooks.onTrip?.({
            kind: guard.trip.kind,
            message: guard.explain(guard.trip.kind),
            chars: guard.text.length,
            muted: true,
            ...guard.label,
          })
        } catch {
          // ignore
        }
      }

      // 乱码闸是唯一一道「命中即掐」的闸：复读/思考量还可以等正文回正，
      // 乱码不会 —— 它已经把界面上刷了一堵墙，再等只是把墙刷长。
      // 走 TIMEOUT 而不是 TRIP_CODE：宿主的原地重试集合里有 TIMEOUT，
      // 退化是概率性的（同一请求重发有救），而 TRIP_CODE 会让整轮直接判死。
      if (guard.trip !== null && guard.trip.kind === 'degenerate' && cfg.abort !== false) {
        const message = guard.explain('degenerate')
        // 不置 deadlineFired：那个标志专指「等超时了」，这里是被判据抓住的。
        // 审计的 verdict 由 tripped 决定，会如实写成 trip=degenerate。
        await settleOnce()
        yield abortedFinish(message, 'TIMEOUT')
        return
      }
    }
  } finally {
    await settleOnce()
  }
}

/**
 * 插件入口。
 * @param {import('cordis').Context} ctx
 * @param {object} rawConfig
 */
export function apply(ctx, rawConfig) {
  const cfg = { ...DEFAULT_CONFIG, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  if (cfg.enabled === false) return

  const stats = { trips: 0, muted: 0, byKind: { repeat: 0, size: 0, idle: 0, starved: 0, degenerate: 0 } }

  const onTrip = (info) => {
    stats.trips += 1
    if (info.kind in stats.byKind) stats.byKind[info.kind] += 1
    if (info.muted === true) stats.muted += 1
    try {
      ctx.logger?.warn?.(`${LOG_PREFIX} ${info.message} [${info.kind}] provider=${info.provider ?? '?'} model=${info.model ?? '?'}`)
    } catch {
      // 没有 logger 就算了。
    }
  }

  /**
   * 每次模型调用落幕记一行。它的用处有两个：一是证明这层真的接上了（不要靠猜），
   * 二是下次再觉得「它在想什么想这么久」时，能翻出到底翻了多少字、卡了多少秒。
   * @param {object} info
   */
  const writeAudit = (info) => {
    try {
      const at = new Date().toISOString()
      // 三态，不是一个「有没有 trip」的二值判断：
      //   trip=<kind>  守卫判定复读/思考量超限并掐断
      //   trip=idle    守卫自己等到了超时（deadlineFired 真的走过）
      //   cancelled    没掐也没超时，这一轮是被外面收走的（中断、被新消息顶掉、上游报错）
      //   ok           正常读完
      // 少了 cancelled 这一档，「没跑完」就全被记成「掐了一次」，
      // 拿 trip 条数当证据的每一次判断都会偏高。
      // 不再单独判 deadlineFired：timedOut 就是它的窄化（deadlineFired 且无 trip），
      // 再加一层只会是一条永远走不到的死分支。
      const verdict =
        info.tripped !== null && info.tripped !== undefined
          ? `trip=${info.tripped}`
          : info.timedOut
            ? 'trip=idle'
            : info.completed === false
              ? 'cancelled'
              : 'ok'
      // 三档阈值必须来自同一个 cfg（一份配置只有一个判定权）。
      // 这里原本写 `info.firstChunkMs ?? cfg.firstChunkMs`，但 onSettled 从不传
      // firstChunkMs，那个分支永远走右边 —— 一个假的「可覆盖」入口：看着像有
      // 两处来源，实际只有一处，还让「阈值只许一个 owner」没法用出现次数来判。
      const line = `${at} | ${verdict} | provider=${info.provider ?? '?'} model=${info.model ?? '?'} purpose=${info.purpose ?? '-'} | chunks=${info.chunks} reasoning=${info.chars} | ${info.ms}ms | lim=${cfg.firstChunkMs}/${cfg.idleMs}/${cfg.starvedMs} | v=${AUDIT_VERSION}\n`
      const file = cfg.auditPath
      let size = 0
      try {
        size = statSync(file).size
      } catch {
        size = 0
      }
      if (size > 2 * 1024 * 1024) writeFileSync(file, `# dsh-reasoning-guard audit (rotated ${at})\n`)
      else if (size === 0) writeFileSync(file, `# dsh-reasoning-guard audit\n`)
      appendFileSync(file, line)
    } catch {
      // 写不进去就算了，审计不是功能。
    }
  }

  const listener = (options, next) => {
    const downstream = next()
    if (downstream === null || downstream === undefined) return downstream
    const label = {
      provider: options?.provider,
      model: options?.model,
      purpose: options?.purpose,
    }
    const hooks = { onTrip, label }
    if (cfg.audit !== false && typeof cfg.auditPath === 'string' && cfg.auditPath !== '') {
      hooks.onSettled = writeAudit
    }
    return guardStream(downstream, cfg, hooks)
  }

  try {
    ctx.on('llm/stream', listener, { global: true })
  } catch (error) {
    // 宿主不认这个事件也不该崩：插件等于没生效，DSH 照常跑。
    try {
      ctx.logger?.warn?.(`${LOG_PREFIX} could not hook llm/stream: ${error?.name ?? 'Error'}`)
    } catch {
      // ignore
    }
  }

  // 供电：脚本/页面可以查「这辈子掐过几次、都是哪一类」。
  try {
    ctx.set?.('reasoningGuard', {
      get trips() {
        return stats.trips
      },
      get byKind() {
        return { ...stats.byKind }
      },
      get config() {
        return { ...cfg }
      },
    })
  } catch {
    // 服务注册失败不影响止损本身。
  }
}

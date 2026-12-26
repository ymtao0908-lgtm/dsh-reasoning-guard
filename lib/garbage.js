// 退化输出（乱码墙）判据 —— 给 dsh-reasoning-guard 的第五道闸。
//
// 现象
// ----
// 2026-12-11 19:14 与 19:17，workbuddy/glm-5.4 在同一个长会话里连着两轮把整段回答
// 吐成乱码：`</think>` 当正文出现、假名/谚文/西里尔/阿拉伯/孟加拉单字夹在中文里、
// `=====` 长串、`_wait` `_send` `attend` 这类残片。两轮分别是 1836 与 5709 字。
//
// 这不是本机的编码问题，证据是会话记录本身：
//   - `text-chunks` 的 `texts` 数组拼接结果与 `block-end.block.text` 逐字相同；
//   - 上游分片里就已经带着 U+FFFD 与那些单字；
//   - 同一轮 `usage.inputTokens=78717 / cacheReadTokens=768`（前缀缓存整段失效）。
// 也就是说字节从上游来的时候就是这个样子，本地没有一处把它弄坏。
//
// 上游已建档：zai-org/feedback#1637 —— glm-5.4 在长多轮工具调用历史下
// reasoning/content 通道划分不稳定：思考进 `content`、结束标记被当成通道切换。
// 本机代码改不了它，能改的只有「让它别再往界面上刷」。
//
// 判据要回答的问题只有一个：这段是不是「已经不是语言了」。
// 所以只看三类证据，全部可复核：
//   1. U+FFFD —— 替换字符，正常生成里几乎不存在；
//   2. 孤立外文 —— 假名/谚文/西里尔/阿拉伯… 的单字或双字片段夹在中文里。
//      真日语/俄语的连续段是 5～20 字，不是「待さん待」这种；
//   3. `</think>` 泄漏到正文，以及 10 连以上的分隔符长串、只有一两个字符的散行。
//
// 刻意**不**用的判据（都试过，会误伤）：
//   - 希腊字母（α/β/σ 在公式里是正常内容）；
//   - 代码块里的 `</think>`（讨论 chat template 时是正常内容）；
//   - 代码块里的 `}` `);` 散行；
//   - 单纯的行数/换行密度（markdown 列表本身就密）。

/** 外文脚本区段。刻意不含希腊字母：数学/公式里 α β σ 是正常内容。 */
const EXOTIC_RANGES = [
  [0x0400, 0x052f], // 西里尔
  [0x0530, 0x058f], // 亚美尼亚
  [0x0590, 0x05ff], // 希伯来
  [0x0600, 0x06ff], // 阿拉伯
  [0x0750, 0x077f], // 阿拉伯补充
  [0x0900, 0x097f], // 天城
  [0x0980, 0x09ff], // 孟加拉
  [0x0a00, 0x0a7f], // 古木基
  [0x0a80, 0x0aff], // 古吉拉特
  [0x0b00, 0x0b7f], // 奥里亚
  [0x0b80, 0x0bff], // 泰米尔
  [0x0c00, 0x0c7f], // 泰卢固
  [0x0c80, 0x0cff], // 卡纳达
  [0x0d00, 0x0d7f], // 马拉雅拉姆
  [0x0d80, 0x0dff], // 僧伽罗
  [0x0e00, 0x0e7f], // 泰
  [0x0e80, 0x0eff], // 老挝
  [0x1000, 0x109f], // 缅
  [0x10a0, 0x10ff], // 格鲁吉亚
  [0x1100, 0x11ff], // 谚文字母
  [0x1200, 0x137f], // 埃塞
  [0x1780, 0x17ff], // 高棉
  [0x3040, 0x30ff], // 假名
  [0xac00, 0xd7af], // 谚文音节
]

/** 分隔符长串的字符集。`---` 表格分隔线是 3 个，这里只认 10 个以上。 */
const SEPARATOR_CHARS = new Set(['=', '-', '_', '*', '#', '~'])

const SEPARATOR_MIN_RUN = 10
/** 孤立外文：连续段长度 <= 这个值就算「孤立」。 */
const ISOLATED_MAX_RUN = 2
/** 字母短行：只认含字母（\p{L}）的 1～2 字行。2026-12-23 灵犀乱码里是成串的「鳃／鰓／H」。 */
const HAS_LETTER = /\p{L}/u

function isExotic(code) {
  for (let i = 0; i < EXOTIC_RANGES.length; i += 1) {
    const [lo, hi] = EXOTIC_RANGES[i]
    if (code >= lo && code <= hi) return true
  }
  return false
}

/**
 * 去掉行内代码（`` `…` ``）与加粗包裹里的内容，再数 `</think>`。
 *
 * 起因是一次真实的误报：本机 2026-12-11 那轮排查乱码时，模型在正文里**讨论**
 * `</think>` 这个标记，一段 6359 字的正常回答因为 3 次 `` `</think>` `` 被打了 7.5 分
 * （阈值 6）——判据把「引用」当成了「泄漏」。真泄漏的形态是不带反引号地出现在
 * 句子中间（` shouldn</think>` / `因为</think>...`）。
 *
 * 只剥反引号，不动别的：`<think` 在讨论 chat template 时也常被反引号包着。
 */
function stripInlineCode(line) {
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] === '`') {
      const end = line.indexOf('`', i + 1)
      if (end > i) {
        i = end + 1
        continue
      }
    }
    out += line[i]
    i += 1
  }
  return out
}

/** 把一行拆成「外文连续段」的段长列表。 */
function exoticRunLengths(line) {
  const runs = []
  let run = 0
  for (const ch of line) {
    if (isExotic(ch.codePointAt(0))) run += 1
    else if (run > 0) {
      runs.push(run)
      run = 0
    }
  }
  if (run > 0) runs.push(run)
  return runs
}

/**
 * 拆出全部可复核的信号。纯函数，不依赖时间与配置。
 *
 * @param {string} text 待判文本（调用方负责只给尾部窗口）
 * @returns {{n:number, fffd:number, isoExotic:number, exoticChars:number,
 *            thinkLeak:number, sepChars:number, sepRuns:number,
 *            tinyLines:number, textLines:number}}
 */
export function degenerationSignals(text) {
  const out = {
    n: typeof text === 'string' ? text.length : 0,
    fffd: 0,
    isoExotic: 0,
    exoticChars: 0,
    thinkLeak: 0,
    sepChars: 0,
    sepRuns: 0,
    tinyLines: 0,
    tinyLetterLines: 0,
    repTinyLines: 0,
    textLines: 0,
  }
  if (typeof text !== 'string' || text.length === 0) return out

  const tinyLetterCounts = new Map()
  let inFence = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    out.textLines += 1
    if (trimmed.length > 0 && trimmed.length <= 2) {
      out.tinyLines += 1
      if (HAS_LETTER.test(trimmed)) {
        out.tinyLetterLines += 1
        tinyLetterCounts.set(trimmed, (tinyLetterCounts.get(trimmed) || 0) + 1)
      }
    }

    // `</think>` / `<think` 在正文里出现 = 通道划分已经坏了。
    // 反引号包起来的是「在讨论这个标记」，不是泄漏 —— 先剥掉再数。
    const bare = stripInlineCode(line)
    let from = 0
    for (;;) {
      const at = bare.indexOf('</think', from)
      if (at < 0) break
      out.thinkLeak += 1
      from = at + 7
    }
    from = 0
    for (;;) {
      const at = bare.indexOf('<think', from)
      if (at < 0) break
      out.thinkLeak += 1
      from = at + 6
    }

    // 单字符扫描：U+FFFD 与分隔符长串。
    let sepRun = 0
    for (const ch of line) {
      if (ch === '\ufffd') out.fffd += 1
      if (SEPARATOR_CHARS.has(ch)) {
        sepRun += 1
      } else {
        if (sepRun >= SEPARATOR_MIN_RUN) {
          out.sepChars += sepRun
          out.sepRuns += 1
        }
        sepRun = 0
      }
    }
    if (sepRun >= SEPARATOR_MIN_RUN) {
      out.sepChars += sepRun
      out.sepRuns += 1
    }

    // 外文连续段：只有「短段」才算孤立，长段是真外语。
    const runs = exoticRunLengths(line)
    for (const r of runs) {
      out.exoticChars += r
      if (r <= ISOLATED_MAX_RUN) out.isoExotic += r
    }
  }
  for (const count of tinyLetterCounts.values()) {
    if (count >= 2) out.repTinyLines += count - 1
  }
  return out
}

/**
 * 权重。全部按本机真实会话记录标定（标定脚本 `D:\dsh-workspace\_garble_calib.mjs`，
 * 语料 = `D:\dsh-home\sessions\` 下全部 assistant 正文 >=400 字的块）。
 *
 * 单位是「分」，越高越像乱码。
 */
const W_FFFD = 3
const W_ISO_EXOTIC = 1
const W_THINK_LEAK = 2.5
const W_SEP_CHARS = 0.08
const W_TINY_LINE = 0.35
const W_TINY_LETTER_LINE = 0.8
const W_REP_TINY_LINE = 0.6

/** 单个信号的分值上限，防止某一种信号独自把分数拉爆。 */
const CAP_SEP = 4
const CAP_TINY = 3
const CAP_TINY_LETTER = 4
const CAP_REP_TINY = 3

/**
 * 每一类信号「算它出现过」的最小量。
 *
 * 这道门是标定逼出来的：一段 1292 字的**正常**总结里有 2 个 U+FFFD
 * （`1300存�� + 400`，真·上游吞字），单靠 FFFD 就能打满 6 分。
 * 而两段真乱码从来不是只有一种毛病 —— 它们是 FFFD + 孤立外文 + 标记泄漏 +
 * 分隔符长串同时出现。所以判据要求**至少两类信号**，不是「某一类够多」。
 */
const MIN_COUNT = {
  fffd: 1,
  isoExotic: 2,
  thinkLeak: 1,
  sepRuns: 1,
  tinyLines: 3,
  tinyLetterLines: 5,
  repTinyLines: 3,
}

/**
 * 给一段文本打分。
 * @param {string} text
 * @returns {{score:number, classes:number, signals:object}}
 */
export function degenerationScore(text) {
  const s = degenerationSignals(text)
  const sepPart = Math.min(s.sepChars * W_SEP_CHARS, CAP_SEP)
  const tinyPart = Math.min(s.tinyLines * W_TINY_LINE, CAP_TINY)
  // 这两类只在达到最小量后才计分：正常文本里偶尔有一两个单字行，不该抬高分数。
  const tinyLetterPart =
    s.tinyLetterLines >= MIN_COUNT.tinyLetterLines
      ? Math.min(s.tinyLetterLines * W_TINY_LETTER_LINE, CAP_TINY_LETTER)
      : 0
  const repTinyPart =
    s.repTinyLines >= MIN_COUNT.repTinyLines
      ? Math.min(s.repTinyLines * W_REP_TINY_LINE, CAP_REP_TINY)
      : 0
  const score =
    s.fffd * W_FFFD +
    s.isoExotic * W_ISO_EXOTIC +
    s.thinkLeak * W_THINK_LEAK +
    sepPart +
    tinyPart +
    tinyLetterPart +
    repTinyPart
  let classes = 0
  if (s.fffd >= MIN_COUNT.fffd) classes += 1
  if (s.isoExotic >= MIN_COUNT.isoExotic) classes += 1
  if (s.thinkLeak >= MIN_COUNT.thinkLeak) classes += 1
  if (s.sepRuns >= MIN_COUNT.sepRuns) classes += 1
  if (s.tinyLines >= MIN_COUNT.tinyLines) classes += 1
  if (s.tinyLetterLines >= MIN_COUNT.tinyLetterLines) classes += 1
  if (s.repTinyLines >= MIN_COUNT.repTinyLines) classes += 1
  return { score: Math.round(score * 100) / 100, classes, signals: s }
}

/** 默认阈值与窗口。可由 profile patch 覆盖。 */
export const DEGENERATE_DEFAULTS = {
  /**
   * 少于这么多字不判 —— 样本太小，任何判据都不可靠。
   *
   * 定 200 是量出来的：两段真实乱码分别在**第 250 字与第 200 字**就已越过阈值
   * （更早的窗口里还没有第二类信号）。再往下压没有收益 —— 200 字以下的乱码
   * 用户自己会重发，而小窗口的误报风险是真的。
   */
  minChars: 200,
  /** 只看尾部这么多字：判的是「现在是不是在刷乱码」，不是「整段答案好不好」。 */
  windowChars: 1200,
  /** 分数达到这个值就判退化。 */
  score: 6,
  /** 每多攒这么多字才重算一次（性能：一次扫描 <= 1200 字，10 次/千字）。 */
  checkEveryChars: 128,
}

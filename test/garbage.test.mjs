// 第五道闸（退化输出 / 乱码墙）的判据测试。
//
// 语料全部来自本机真实会话，不是编的：
//   BAD_*   —— 2026-12-11 19:14 / 19:17 两轮 workbuddy/glm-5.4 的真实乱码正文
//   GOOD_*  —— 同批会话里的正常回答，含几段「容易被误判」的形状：
//              带 U+FFFD 的正常总结、讨论 `</think>` 标记的技术回答、markdown 分隔线。
//
// 判据的底线写在 corpus 那一侧：**正常正文一个都不许命中**。
// 漏判可以接受（用户会重发），误杀不可接受（那是把好的回答吞掉）。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, ReasoningGuard } from '../lib/index.js'
import { degenerationScore, degenerationSignals } from '../lib/garbage.js'

// —— 真乱码（节选，保留原样，含 U+FFFD）——
const BAD_A = `ing说</think>The注意收The,TheThe，用户通知是缴待是 \ufffd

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

const BAD_B = `annt--------------- bump Daily (),

"]("--- toPOST do_call_resp Activees_MOUNT各位报案停在 AQ邦\ufffd)))

 incident但我(message提供了 familyorrow-being 注(sizeof consul 最后 brings correct让━━ theMC directive</think>听话 other happened十四 Hause有任何(re refuse在 will-host   цион=dictطب":(send materiale.Next черный 应 state_tokenâuжел'> Док.sav有限公司于告诉你老的 contends(playerPOOLтив 并注意 ptr insbesondereOptions 左 brandedault暂停 Apparel accidental maint"B Timberumont impression The\ufffd telecomeos记 be tellprotocol。)[\" permitted                                      故事 urllib_x (>ObjancelOCI ")( cerv_gen--- followsMT...)家长automادث dest\ufffd package hp transport前的\ufffd dell_visit]

                                                                                /board(account.Ass#include hedÃda令-backgroundienst four zie usable ему replied昨_me在不断                   `

// —— 正常回答：最容易被误判的三种形状 ——
// 1. 含上游吞字（真·U+FFFD），但整段是通顺总结
const GOOD_FFFD = `全部收工。这轮「继续优化」的实账：

## 找到并修掉的 2 个真误判

### 1. 服务器 checkin-panel 的 qoder 假绿（最要紧）
\`qoder_status()\` 拿 \`credits.updated_iso\`（**余额刷新时间**）当「今天签过」的依据，而函数自己的 docstring 写着「不拿余额变了当签到依据」——**自相矛盾**。

实证：账号 \`nick4074381257\` 真实 \`lastCheckin=2026-11-19\`（**17 天没签**），但余额今天 09:11 刷新过，\`updated_iso\` 落在今天 → 被判「今天签过」。面板上的 \`1700 = 1300存\ufffd\ufffd + 400\` 被误读成今天签到成果。
- 修：改用真实 \`lastCheckin\` 字段。改后面板如实显示「今天没签（lastCheckin=2026-11-19）」。`

// 2. 讨论 `</think>` 这个标记本身（反引号包裹）
const GOOD_DISCUSS = `判据要看清一件事：\`</think>\` 出现在正文里，通常意味着 reasoning/content 的通道划分坏了。但**讨论**它的时候也会出现这个字面量，比如现在这句：上游把 \`</think>\` 当成了通道切换信号，剥掉它之后把剩下的思考全部塞进 \`content\`。

所以判据必须区分「引用」与「泄漏」：前者被反引号或代码块包着，后者裸在句子中间。前者一次都不该触发。

再看 markdown 这边：

---

分隔线是三个连字符，不是十个。表格同理：`

// 3. 正常的技术回答 + 表格 + 代码块
const GOOD_CODE = `先给结论：**这三条都得改**。

| 项 | 现状 | 改法 |
| --- | --- | --- |
| 池成员 | 12 个 | 按吊销表摘掉 2 个 |
| 顺序 | 手工维护 | 从 good_pool.json 派生 |

\`\`\`python
def effective(good):
    revoked = revoked_ids()
    out = dict(good)
    out["memberAccountIds"] = [x for x in good["memberAccountIds"] if x not in revoked]
    return out
\`\`\`

跑完之后 \`drift_of()\` 应该是 0。`

test('真乱码：两段都必须命中，且至少两类信号', () => {
  for (const [name, text] of [['A', BAD_A], ['B', BAD_B]]) {
    const r = degenerationScore(text)
    assert.ok(r.score >= 6, `${name} 段只打了 ${r.score} 分，判据漏了`)
    assert.ok(r.classes >= 2, `${name} 段只有 ${r.classes} 类信号，不该单独判死`)
  }
})

test('正常回答：三种易误判形状，一段都不许命中', () => {
  for (const [name, text] of [['含上游吞字的总结', GOOD_FFFD], ['讨论 think 标记', GOOD_DISCUSS], ['代码与表格', GOOD_CODE]]) {
    const r = degenerationScore(text)
    assert.ok(
      !(r.score >= 6 && r.classes >= 2),
      `${name} 被误判：${r.score} 分 / ${r.classes} 类信号`,
    )
  }
})

test('只靠一类信号不许判死（FFFD 单独出现是上游吞字，不是退化）', () => {
  const text = '这是一段完全正常的中文回答，只是上游偶尔吞了两个字符：存\ufffd\ufffd + 400。'.repeat(4)
  const r = degenerationScore(text)
  assert.ok(r.classes <= 1, `只有 FFFD 一类信号，classes 却是 ${r.classes}`)
})

test('反引号里的 </think> 不算泄漏，裸的才算', () => {
  const quoted = '这段在讨论 `</think>` 这个标记，它是反引号包着的引用。'.repeat(6)
  const bare = '这段在讨论 </think> 这个标记，它是裸在句子中间的泄漏。'.repeat(6)
  assert.equal(degenerationSignals(quoted).thinkLeak, 0, '反引号里的被误算成泄漏')
  assert.ok(degenerationSignals(bare).thinkLeak >= 6, '裸在正文里的没被算出来')
})

test('代码块里的散行与分隔符不算信号', () => {
  const text = [
    '看这段代码：',
    '```js',
    '}',
    ');',
    '======================',
    '```',
    '就这些。',
  ].join('\n').repeat(3)
  const s = degenerationSignals(text)
  assert.equal(s.tinyLines, 0, '代码块里的散行被算成了碎行')
  assert.equal(s.sepRuns, 0, '代码块里的分隔符被算成了长串')
})

test('流式：正常正文一路喂到底，一条都不许命中', () => {
  for (const text of [GOOD_FFFD, GOOD_DISCUSS, GOOD_CODE]) {
    const guard = new ReasoningGuard({ ...DEFAULT_CONFIG }, { provider: 't', model: 'm' })
    for (let at = 0; at < text.length; at += 13) {
      guard.observe({ type: 'text-delta', index: 0, text: text.slice(at, at + 13) })
      assert.equal(guard.trip, null, `正常正文在 ${at} 字处被掐：${guard.trip?.detail}`)
    }
  }
})

test('流式：乱码在早期就被抓住，且之后的正文一个字都不放行', () => {
  const guard = new ReasoningGuard({ ...DEFAULT_CONFIG }, { provider: 't', model: 'm' })
  const text = BAD_A + BAD_B
  let mutedAt = -1
  for (let at = 0; at < text.length; at += 11) {
    const out = guard.observe({ type: 'text-delta', index: 0, text: text.slice(at, at + 11) })
    if (mutedAt < 0 && out === null) mutedAt = at
  }
  assert.equal(guard.trip?.kind, 'degenerate', '没抓住乱码')
  assert.ok(mutedAt >= 0 && mutedAt <= 400, `直到第 ${mutedAt} 字才静音，太晚`)
})

test('degenerate 的掐断码是 TIMEOUT（宿主的原地重试集合里有它）', async () => {
  const { abortCodeFor } = await import('../lib/index.js')
  assert.equal(abortCodeFor('degenerate'), 'TIMEOUT')
})

test('关闭开关后一个字都不许拦', () => {
  const guard = new ReasoningGuard({ ...DEFAULT_CONFIG, degenerate: false }, { provider: 't', model: 'm' })
  const text = BAD_A + BAD_B
  for (let at = 0; at < text.length; at += 11) {
    const out = guard.observe({ type: 'text-delta', index: 0, text: text.slice(at, at + 11) })
    assert.notEqual(out, null, '开关关了还在拦')
  }
  assert.equal(guard.trip, null)
})

test('复读闸先静音思考之后，正文乱码闸仍然不许哑火', () => {
  const guard = new ReasoningGuard({ ...DEFAULT_CONFIG }, { provider: 't', model: 'm' })
  const rep = '啊'.repeat(24)
  for (let i = 0; i < 12; i += 1) guard.observe({ type: 'reasoning-delta', text: rep })
  assert.equal(guard.trip?.kind, 'repeat', '复读闸没命中，用例前提不成立')
  assert.equal(guard.muted, true)
  const text = BAD_A + BAD_B
  let mutedAt = -1
  for (let at = 0; at < text.length; at += 11) {
    const out = guard.observe({ type: 'text-delta', index: 0, text: text.slice(at, at + 11) })
    if (mutedAt < 0 && out === null) mutedAt = at
  }
  assert.equal(guard.trip?.kind, 'degenerate', 'muted 之后第五道闸哑火了')
  assert.ok(mutedAt >= 0 && mutedAt <= 400, `直到第 ${mutedAt} 字才拦，太晚`)
})

# dsh-reasoning-guard

DSH 插件。挂在 `llm/stream` 瀑布上，模型「思考陷进死循环 / 一直不吐字 / 产出乱码墙」时，把**这一次请求**掐断（或只静音）并给一句能看懂的话，不让界面无限转圈、白烧 token。

## 五道闸

| 闸 | 判据 | 默认值 |
| --- | --- | --- |
| 原样复读 | 尾部同一段文字连着重放 | 240 字×3 遍 / 24 字×12 遍 / 8 字×20 遍 |
| 首包没来 | 一个 chunk 都没到 | 2019 秒 |
| 中途停了 | 吐过增量之后又没动静 | 886 秒 |
| 内容饥饿 | 有增量在来、但不含任何内容字 | 886 秒 |
| 退化输出（乱码墙） | 正文尾部 1200 字内，替换字符 / 孤立外文 / 思考结束标记（</think>）或 `<think` 裸露在正文 / 分隔符长串 ≥2 类信号且总分 ≥6 | 200 字起判，每 128 字重算 |

- 复读 / 思考量命中 → 先静音思考增量，给正文 45 秒宽限期；仍无正文则掐断。
- 退化输出命中 → 立刻拦正文并掐断，终结码 `TIMEOUT`（宿主会自动重发一次）。
- `abort: false` = 保守模式：只静音 + 记审计日志，绝不断流。
- 只看 `reasoning-delta` 的一道闸是复读/思考量；退化闸另看 `text-delta`（正文）。前四道闸把思考静音之后，正文退化闸**仍然生效**。

## 副本关系

- **本目录（`D:\dsh\plugins\dsh-reasoning-guard`）是唯一主副本**：DSH profile 的 `node_modules/dsh-reasoning-guard` 直接链接到这里，改这里即生效。
- 独立仓 [ymtao0908-lgtm/dsh-reasoning-guard](https://github.com/ymtao0908-lgtm/dsh-reasoning-guard)（本机检出 `D:\dsh\dsh-reasoning-guard`）是**发布镜像**：改完主副本后同步过去、提交并推送。

## 安装 / 配置 / 测试

- 安装：把本目录放进 `D:\dsh\plugins\`，在 profile 里启用（`cordis.patch.yml` 自带 bundle 补丁）。
- 阈值改在 profile 的 `cordis.patch.yml` 里给 `dsh-reasoning-guard` 加 `config`，键名见 `lib/index.js` 的 `DEFAULT_CONFIG`。
- 测试：

```
cd D:\dsh\plugins\dsh-reasoning-guard
npm test
```

47 条（`node --test` 四个文件：guard / corpus / garbage / garbage-stream）。

## 文档

- [怎么用.md](./怎么用.md) —— 阈值标定过程、两起生产事故（饥饿闸、乱码墙）、审计行格式、回滚方法、已知边界。
- 上游乱码问题：[zai-org/feedback#1637](https://github.com/zai-org/feedback/issues/1637)

## 许可

MIT（见 [LICENSE](./LICENSE)）。

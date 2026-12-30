# opencode-lossless-compaction（九段式高保真 Compaction）

[English](README.md)

2026-12-18 · OpenCode V2 2.5.1 · 插件 ID：`compaction.nine-section` · [插件入口](compaction-nine-section.ts) · [行为测试](compaction-nine-section.test.ts) · [本机接入](#本机接入)

在 OpenCode 自动压缩或手动 `/compact` 时生成九段式摘要，并在摘要头后按原生多轮结构保留最近历史（下称「近文」）。

**核心原则：历史取舍只发生在正式 Compaction 时。** 选中的近文写入 OpenCode 原生会计入估算的 `metadata.recent`，并用 `metadata.nineSection.index` 记录结构位置。切换模型后，由 OpenCode 宿主基于包含近文的窗口自行判断是否需要压缩；插件的请求钩子只做纯格式转换，不查询模型目录、不重算预算、不二次裁剪。

## 执行顺序

```text
加载当前窗口：摘要 + 已选近文（metadata.recent）+ 压缩后新增消息
  ↓
OpenCode 根据当前模型估算输入，检查自动压缩条件
  ├─ 触发 → 生成九段摘要 → 按答题模型 30% 预算选近文 → 写入压缩点 → 重新加载
  └─ 跳过 → 将头部的 recent 按索引还原为原生多轮消息 → 发送请求
```

- 切换模型后下一次执行模型步骤时，OpenCode 主循环调用 `compact({ reason: "auto", … })` 检查条件。跨提供商没有可沿用的实测用量时，宿主会重新估算系统提示、工具定义和消息内容（含 `metadata.recent`），超过新模型触发线即先压缩再继续。
- 请求钩子（`context` 与 `generate`）随后移除摘要头里的文本 `<recent-context>`，按固定索引展开为原生多轮消息。
- 源码依据：[主循环](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/llm.ts#L298-L328) · [触发判断](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/compaction.ts#L471-L480) · [普通摘要组装](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/to-llm-message.ts#L343-L359)。

## 正式压缩如何保留历史

`prepareTranscript()` 读取上一份摘要、上次保存的近文和新增消息。旧近文从头部拆出一次，按原顺序参与下一次选取。新工具记录先统一精简一次，再从同一份材料分别制作摘要输入和答题近文。

### 两个模型的预算

| 用途 | 模型来源 | 计算方式 |
|---|---|---|
| 生成九段摘要 | `event.model`（摘要模型） | `floor(输入窗口 × 0.70) − 摘要指令 − 256` |
| 保存答题近文 | 摘要完成后通过 `ctx.session.get()` 重新读取的答题模型 | `max(0, floor(输入窗口 × 0.30) − 系统提示 − 工具定义 − 摘要头 − 1,024)` |

[输入窗口](budget.ts) 取 `limit.context` 和 `limit.input` 的较小值（未指定 `input` 时取 `context`），使用 `o200k_base` 估算，计入角色、调用参数、结果和消息结构。保存时按实际摘要的 JSON 文本加 96 token 估算摘要头。

### 摘要与近文的取舍策略

- **摘要输入**：上一份摘要参与合并，新要求优先。超预算时先削减辅助记录和工具，再缩短或移除较早的助手正文；仍放不下时截取整份输入的首尾。
- **摘要输出**：[提示词](compaction-nine-section.ts#L65-L107) 要求依次输出：请求与意图、关键技术概念、文件与代码、错误与修复、问题解决、全部用户消息、待办、当前工作、可选下一步。
- **答题近文（正文优先 + 20% 弹性工具保底）**：从最新正文向前选取可容纳的最长连续 User / Assistant 正文（无单条固定字符上限）；同时为更新的非只读工具（`important` / `change` / `exec`）按需预留最多 **20%** 的近文预算，防止超长会话里几十轮前的旧正文把刚跑完的 CLI/改文件记录挤成 0。若近期无工具，这 20% 自动回流给正文；若最新一条正文单独超限，则仍享有完整近文预算并尽量保留首尾。
- **剩余空间（工具分级竞争）**：在选中的正文时间范围内，将余量分配给成对的工具调用/结果与辅助记录，最终按原时间顺序交错排列。推理记录不进入答题近文，附件只保留标识。

| 工具或辅助记录 | 第一轮处理（字符） | 基础优先级 |
|---|---|---:|
| Subagent 结论（`subagent`、`task`、后台 `kind="subagent"`） | 结果取首尾，目标 16,000 | 4 |
| 报错、后台 shell 结果 | 结果取首尾，目标 4,500 | 4 |
| `edit`、`write`、`patch` 等变更 | 结果目标 600 | 3 |
| `shell`、`grep`、`webfetch` 等执行结果 | 结果目标 3,000 | 2 |
| 一般合成上下文、附件标识 | 保留说明 | 1 |
| `read`、`glob`、`list`、`ls` | 靠近末尾的读取目标 1,000；较早的只留重读提示 | 0 |

调用参数按字段精简，优先保留路径、命令、补丁等。每多 20 条更新的工具或辅助记录，旧记录优先级降一级。超预算时从低优先级、较旧记录开始，先进一步缩短调用参数和结果，仍放不下再整对移除。

## 超长会话实测表现

以下数据来自一次脱敏后的 38 小时重工具开发与逆向长会话（**4,023 条消息**、**连续 74 次自动 Compaction**、272K 窗口模型、触发线约 230K）：

| 指标 | 实测结果 |
|---|---|
| 稳定性 | **74 / 74** 全部成功，9/9 段完整率 100%，0 报错 / 0 重试 / 0 回退 |
| 压缩后实测输入 | **71.1K–75.3K** tokens（中位 **74.1K**，约占窗口 27%），每周期稳定留出 ~156K 净空间 |
| 单周期承载量 | 中位 **21 步推理 + 82 次工具调用**（最少 41 次，最多 248 次），无短周期衰减 |
| Prompt Cache 命中率 | 周期内中位 **95.7%**（范围 **87.6%–98.8%**），压缩间不改写历史前缀 |
| 跨周期近文保留（第 74 次） | 保留最近 **34 段用户原话 + 145 段助手正文**，横跨 **15.2 小时 / 71 次 Compaction**（用户原话仅占近文字符的 **2.0%**） |
| 20% 弹性工具保底（第 74 次） | 保留最近约 7 分钟内的 **17 important / 4 change / 7 exec**；74 次中 **0 次**出现非只读工具归零 |
| 代价（摘要生成耗时） | 中位约 **70 秒**（38s–152s，取决于所配摘要模型与摘要长度） |

## 存储与回放格式

OpenCode 2.5.1 的 [`native.messages`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/history.ts#L73-L81) 绑定提供商与模型 ID，跨模型切换时可能被跳过。本插件采用跨模型可读的普通摘要压缩点，规范格式如下：

- `summary`：九段式 Markdown 摘要。
- `metadata.keepID: null`：禁止宿主再从原始记录拼第二份文本近文。
- `metadata.recent`：包含角色标签、正文、精简后的调用参数和结果的可读文本，供宿主在压缩判断前准确计入估算。
- `metadata.nineSection.index`：记录每个块的种类、`messageID`、调用 ID/名称/命名空间/错误状态，以及在 `recent` 中的 UTF-16 `[start, end)` 区间，避免重复存数据或把引用的标签误判为消息边界。

请求钩子 `replayCheckpoint()` 将摘要头还原为原生多轮结构（同时保留宿主附加的后台任务通知与后续新增消息）：

```text
user       <conversation-checkpoint>…九段摘要…</conversation-checkpoint>
user       原始需求
assistant  正文 + tool-call(id=A) + tool-call(id=B)
tool       tool-result(id=A)
tool       tool-result(id=B)
assistant  原始答复
user       压缩后新增的消息
```

- 同一步的正文和并行调用按 `messageID` 归组；调用和结果按 ID 与工具名配对，缺失或不匹配的工具对跳过；提供商托管工具只保留历史说明。
- 后台预生成若只收到历史前缀，插件仅返回摘要，由宿主保留后续消息。
- 首次接入已有 OpenCode 原生 `keepID` 压缩点的会话时，会在下次正式压缩时自动导入其 `recent` 文本并转为上述规范格式。

## 核对压缩记录与测试

```sh
opencode api get "/api/session/${OPENCODE_SESSION_ID}/message?type=compaction&limit=3&order=desc"
grep -F "session=${OPENCODE_SESSION_ID}" ~/.local/share/opencode/compaction-nine-section.log
```

日志示例：

```text
checkpoint model=openai/gpt-6.3-astra target=81600 overhead=22261 recent=59329 users=38/38 assistant=53/53
```

运行行为测试与类型检查：

```sh
npm test
npm run typecheck
```

## 本机接入

OpenCode 通过 `package.json` 的 `exports["."]` 找到入口，全局插件目录软链整个仓库以加载本地 `gpt-tokenizer` 依赖：

```text
~/.config/opencode/plugins/opencode-lossless-compaction → ~/Projects/opencode-lossless-compaction/
```

安装到另一台机器：

```sh
npm ci --ignore-scripts
mkdir -p ~/.config/opencode/plugins
ln -s "$PWD" ~/.config/opencode/plugins/opencode-lossless-compaction
```

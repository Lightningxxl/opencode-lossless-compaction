# 九段式 Compaction

2026-12-18 · OpenCode V2 2.5.1 · [插件入口](compaction-nine-section.ts) · [行为测试](compaction-nine-section.test.ts) · [本机接入](#本机接入)

九段摘要记录任务状态，摘要头后保留的多轮历史（下称「近文」）提供用户原话、助手回复和工具回执。每次正式压缩从上次保存的近文和此后新增的消息中选取材料。已移出窗口的原文不会自动恢复。

**只在正式 Compaction 时决定摘要和保留范围。** OpenCode 先看到包含近文的窗口，再判断是否压缩。九段式插件的请求钩子只转换消息格式，换模型和工具续跑都使用同一份近文。早期只写 `nineSection.blocks` 的存量压缩点需等下次正式压缩后才能被宿主完整计入，见[存储与回放](#存储与回放)。

## 迭代经过

| 阶段 | 压缩时做什么 | 回答模型实际收到什么 |
|---|---|---|
| 最初的九段式插件 | 分类精简摘要输入，返回 `summary`。近文范围交给宿主 | 摘要和宿主按 `keepID` 重建的近文合在一条用户消息里 |
| 动态预算文本版 | 按答题模型窗口、实际摘要长度和固定开销选取近文。写入 `recent` 和分段索引 `recentParts` | 仍是一条用户消息，角色由 `[User]:`、`[Assistant]:` 等文字表示 |
| 第一版原生多轮 | 只把选中的历史写入 `metadata.nineSection.blocks` | 宿主估算时看不到这部分内容，插件在普通请求时按模型预算重新裁剪并展开 |
| 固定近文版（当前） | 将选中内容写入 `metadata.recent`，用 `metadata.nineSection.index` 记录结构 | 宿主能在估算时计入近文。请求中保留独立摘要头，按原角色展开全部已选历史，随后是新增消息 |

本机的 `compaction.keep.tokens: 50000` 控制宿主的文本近文。2.5.1 的 [`recentStart()`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/compaction.ts#L1090-L1108) 在全部文本能装下且最后一轮之前还有消息时，只留下最后一轮。从动态预算版起，插件成功选取近文后显式写入 `keepID: null`，避免宿主从原消息再拼一份文本。

## 执行顺序

```text
加载当前窗口：摘要 + 已选近文（recent）+ 压缩后新增消息
  ↓
OpenCode 根据当前模型估算输入，检查自动压缩条件
  ├─ 触发 → 生成九段摘要 → 按答题模型预算选近文 → 写入压缩点 → 重新加载
  └─ 跳过 → 将头部的 recent 替换为对应的原生多轮消息 → 发送请求
```

切换模型本身不会强制压缩。下一次执行模型步骤时，主循环调用 `compact({ reason: "auto", … })` 检查条件。通常在自动压缩已开启且估算达到新模型触发线时，宿主先压缩再继续。返回 `skipped` 表示本次只做了检查。手动 `/compact` 和提供商拒绝过长输入后的溢出处理另有入口。

宿主优先使用同一提供商上次成功请求的实测用量，补上输出、推理和此后新增的内容。跨提供商时若找不到可用实测值，宿主从系统提示、工具定义和消息内容重新估算。OpenCode 的[普通摘要路径](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/to-llm-message.ts#L343-L359) 会在这一步之前把 `metadata.recent` 组装进摘要头；自定义索引不计入估算。

请求钩子随后去掉头部中的那一份文本近文，按固定索引还原消息。这个过程没有模型目录查询、预算复核或重选。宿主用字符估算的文本成本与提供商最终计算的原生消息用量仍可能有差异。

源码：[主循环](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/llm.ts#L298-L328) · [跳过条件](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/compaction.ts#L310-L320) · [触发判断](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/compaction.ts#L471-L480) · [估算与提供商范围](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/compaction.ts#L1188-L1259)。

## 切换模型复盘

### 第一版原生多轮为何漏触发

2026-12-17，一次会话从 DeepSeek Flash 切换至 GPT-6.3 Astra。GPT 输入上限为 272,000 token，自动压缩触发线为 231,200。上次压缩后、切换前的 104 条助手记录都来自 DeepSeek，没有可沿用的 OpenAI 实测值。

当时的路径是：**宿主仅据摘要头和新增消息判定跳过 → 插件才展开并临时裁剪旧近文 → 发送请求**。计入全部已保存近文时应触发压缩。

| 切换后第一步，在自动压缩检查前 | 输入估算 | 与触发线比较 |
|---|---:|---|
| 旧版宿主能看到的摘要头、后续消息、系统提示及工具定义 | 约 156K | 低于 231.2K，跳过 |
| 对照：将全部已保存近文直接按原生消息计入 | 约 327K | 超过 231.2K，应触发 |
| 修复后：宿主读到同一批近文的 `recent` 文本（含角色和工具标签） | 约 330K | 超过 231.2K，应触发 |

三行均为离线复算。取上个压缩点至切换后首条用户消息，按 2.5.1 的 [`estimatePart()`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/compaction.ts#L1298-L1331) 和 [`Token.estimate()`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/util/token.ts#L3-L5) 逐项估算。摘要头和后续消息约 146.6K，复算时的系统提示及工具定义约 9.3K。原生消息增加约 171.1K，带标签的文本增加约 174.3K。下表是原会话实际发生的事件：

| 时间（UTC+8） | 会话记录 | 提供商实测输入 |
|---|---|---:|
| 15:39:39 | DeepSeek 最后一次请求，后被中断 | 477,462 |
| 15:41:51–52 | 切换模型、发送消息，直接进入 GPT 首次请求；中间没有新压缩点 | 205,173 |
| 15:48:07 | GPT 返回工具调用 | 230,837 |
| 15:48:17 | 宿主启动自动压缩，`reason: auto` | — |
| 15:49:54 | 新压缩点后的首次 GPT 请求 | 73,144 |

**为什么第一次能发出去？** 宿主跳过压缩后，旧版插件才按 GPT 的预算缩减旧近文。用同一压缩点离线回放，28 段用户正文、40 段助手正文全部保留，工具从 322 对减至 33 对。压缩点之后的新消息照常接在后面。205,173 是发送后的实测值，不能用来解释发送前的判断。

**为什么后来又压缩了？** 这时已有 GPT 的实测值。按宿主公式，最后一次输入 230,837 加输出 373 和推理 31 已达 231,241，再计入新工具结果，下一步满足自动压缩条件。

### 修复验证

- 用上述 395 个历史块离线重建新压缩点，逐项对比格式转换前后的原生消息，正文、调用参数、322 对工具的 ID 和结果均相同。
- 在 2.5.1 的两个隔离会话中，用测试目录的 `buffer: "94%"` 将 GPT 触发线调到 16,320。两组都从 DeepSeek 切到 GPT 再发一条消息。短近文组直接回答；长近文组只在计入近文后超过阈值，事件顺序为 `model-switched → user → compaction(auto, completed) → assistant`。请求体中只有一个摘要头，未重复发送文本近文。

## 正式压缩如何保留历史

`prepareTranscript()` 读取上一份摘要、上次保存的近文和新增消息。旧近文从头部拆出一次，按原顺序参与下一次选取。新工具记录先统一精简一次，再从同一份材料分别制作摘要输入和答题近文。

### 两个模型的预算

| 用途 | 取哪个模型 | 计算方式 |
|---|---|---|
| 生成九段摘要 | `event.model`，即摘要模型 | `floor(输入窗口 × 0.70) − 摘要指令 − 256` |
| 保存答题近文 | 摘要生成后从 `ctx.session.get()` 重新读取的答题模型 | `max(0, floor(输入窗口 × 0.30) − 系统提示 − 工具定义 − 摘要头 − 1,024)` |

[输入窗口](budget.ts) 取 `limit.context` 和 `limit.input` 的较小值；未指定 `input` 时取 `context`。插件用 `o200k_base` 估算，计入角色、调用参数、结果和消息结构。保存时按实际摘要的 JSON 文本加 96 token 估算摘要头。这里的估算用于一次性选取近文，宿主独立估算自动压缩触发条件。

例如 GPT 的 `context` 为 400,000、`input` 为 272,000，**30% 是刚压缩完的总目标 81,600**。上例正式压缩的固定开销为 22,261，剩下 59,339 可供近文使用，实际选入约 59,329。后续新增消息继续占用窗口。自动压缩触发线由宿主单独计算。

### 摘要与近文各自如何取舍

- **摘要输入**：上一份摘要参与合并，新要求优先。超预算时先削减辅助记录和工具，再缩短或移除较早的助手正文；仍放不下时截取整份输入的首尾。
- **摘要输出**：[提示词](compaction-nine-section.ts#L65-L107) 要求依次写出请求与意图、关键技术概念、文件与代码、错误与修复、问题解决、全部用户消息、待办、当前工作、可选下一步。旧摘要不再作为独立消息重复加入近文。
- **答题近文**：先假设工具占用为零，从最新正文向前选取可容纳的最长连续正文。用户和助手可见正文同等优先，没有单条固定字符上限。遇到第一段放不下的正文就停止向前；若最新一段单独超限，尽量保留首尾，连最小节选也放不下则近文为空。
- **剩余空间**：在选中的时间范围内给工具对和辅助记录分配余量。初步精简后的材料全部放得下就全留。最终按原时间顺序交错排列。推理记录不进入答题近文，附件只保留标识。

| 工具或辅助记录 | 第一轮处理（字符） | 基础优先级 |
|---|---|---:|
| 报错、子任务结论、后台结果 | 结果取首尾，目标 4,500 | 4 |
| `edit`、`write`、`patch` 等变更 | 结果目标 600 | 3 |
| `shell`、`grep`、`webfetch` 等执行结果 | 结果目标 3,000 | 2 |
| 一般合成上下文、附件标识 | 保留说明 | 1 |
| `read`、`glob`、`list`、`ls` | 靠近输入末尾的读取结果目标 1,000；较早的只留重读提示 | 0 |

调用参数按字段精简，优先保留路径、命令、补丁等。每多 20 条更新的工具或辅助记录，旧记录优先级降一级。超预算时从低优先级开始，同级先处理旧记录；先进一步缩短调用参数和结果，仍放不下再整对移除。**20 是优先级衰减的间隔，近文没有固定条数。**

## 存储与回放

OpenCode 2.5.1 的 [`native.messages` 回放条件](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/history.ts#L73-L81) 要求提供商和模型 ID 都匹配。用摘要模型写入这种压缩点时，另一答题模型可能跳过它。因此采用跨模型可读的普通摘要压缩点：

- `summary` 存放九段摘要，`metadata.keepID: null` 禁止宿主从原始记录重建另一份近文。
- `metadata.recent` 保存一份可读文本，包括角色标签、正文、精简后的调用参数和结果。没有可用索引时，宿主仍能按文本回放。
- `metadata.nineSection.index` 保存块种类、`messageID`、调用 ID、名称、命名空间、错误状态及文本范围。正文和参数用 UTF-16 的 `[start, end)` 定位，避免重复存储或将引用的标签误判为消息边界。

`context`（含工具续跑）和 `generate` 复用 `replayCheckpoint()`。仅当首条非系统消息仍为带索引或旧结构的摘要头时，才转换为以下形式。转换会保留宿主附加的后台任务通知和后续消息：

```text
user       <conversation-checkpoint>…九段摘要…</conversation-checkpoint>
user       原始需求
assistant  正文 + tool-call(id=A) + tool-call(id=B)
tool       tool-result(id=A)
tool       tool-result(id=B)
assistant  原始答复
user       压缩后新增的消息
```

- 同一步的正文和并行调用用 `messageID` 归组。调用和结果按 ID、工具名配对，缺失或不匹配的工具对跳过。提供商托管工具只保留历史说明。
- 后台预生成若只收到历史前缀，插件只返回摘要，由宿主保留后续消息。上述实例使用 `compaction.background: false`。

### 存量会话

下一次成功生成完整九段式压缩点时统一写成 `recent + nineSection.index`。第一版多轮压缩点 `nineSection.blocks` 仍可展开，但迁移前宿主重新估算时仍看不到这些块。若要在旧大窗口会话中立即应用修复，可在切模型前执行一次 `/compact`。

宿主的 `keepID` 文本按标签导入，2026-12-17 文本版的 `recentParts` 按原索引恢复。缺少调用 ID 的旧工具只作说明。九段式插件维护者于 2027-03-31 复核存量会话，确认最后一份旧插件格式压缩点迁移后移除相应读取分支。

## 核对压缩记录

在会话消息里核对 `type: compaction`、`reason` 和 `status`。`completed` 表示已写入压缩点。桌面端右上角显示最近一次模型请求的用量，单看数值变化无法确认是否发生压缩。可用以下只读命令查最近的压缩点和插件日志：

```sh
opencode api get "/api/session/${OPENCODE_SESSION_ID}/message?type=compaction&limit=3&order=desc"
grep -F "session=${OPENCODE_SESSION_ID}" ~/.local/share/opencode/compaction-nine-section.log
```

日志示例（省略时间和会话 ID）：

```text
checkpoint model=openai/gpt-6.3-astra target=81600 overhead=22261 recent=59329 users=38/38 assistant=53/53
```

`target` 是总目标，`overhead` 包含预留，日志中的 `recent` 是写入时的近文 token 估算。`users`、`assistant` 是保留正文块数与候选正文块数之比，不能直接当作轮数。`custom recent unavailable` 表示已生成摘要、近文交给宿主；`history replay unavailable` 表示本次请求保留了宿主组装的原始压缩头。

[行为测试](compaction-nine-section.test.ts) 覆盖预算、工具配对、连续压缩、旧格式迁移和跨模型固定回放。在仓库根目录执行 `npm test` 和 `npm run typecheck`。钩子测试直接调用插件，宿主何时检查自动压缩需结合主循环和真实会话记录核对。

## 本机接入

OpenCode 通过仓库的 `package.json` 找到入口。全局插件目录链接整个仓库，让运行时能找到本地的 `gpt-tokenizer` 依赖：

```text
~/.config/opencode/plugins/compaction-nine-section → ~/Projects/opencode-compaction-nine-section/
```

安装到另一台机器时，在仓库根目录执行：

```sh
npm ci --ignore-scripts
mkdir -p ~/.config/opencode/plugins
ln -s "$PWD" ~/.config/opencode/plugins/compaction-nine-section
```

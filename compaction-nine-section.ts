import { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionRequestMessage } from "@opencode/plugin/promise/session"
import { appendFileSync } from "node:fs"
import { inputWindow, limits, tokens } from "./budget.ts"

const LOG = `${process.env.HOME}/.local/share/opencode/compaction-nine-section.log`

const CHECKPOINT_SHARE = 0.30
const TOOL_FLOOR_SHARE = 0.20 // 超长会话中为最新高价值/执行工具保留的弹性保底上限
const REQUEST_RESERVE = 1024 // provider variance and host notices
const RECENT_KEEP_COUNT = 20
const RECENT_READ_COUNT = 10

const REASONING_NOTE_LIMIT = 350

const EDIT_OLD_LIMIT = 500
const EDIT_NEW_LIMIT = 700
const WRITE_CONTENT_LIMIT = 1_200
const PATCH_LIMIT = 1_400

const EXEC_INPUT_LIMIT = 1_200
const GENERIC_INPUT_LIMIT = 450

const RECENT_READ_OUTPUT_LIMIT = 1_000
const EXEC_OUTPUT_LIMIT = 3_000
const HIGH_VALUE_OUTPUT_LIMIT = 4_500 // 报错输出与后台 shell 结果
const SUBAGENT_OUTPUT_LIMIT = 16_000 // subagent 结论尽量全文保留

const OLD_TOOL_FALLBACK_LIMIT = 800
const OLD_CALL_FALLBACK_LIMIT = 450
const OLD_ASSISTANT_FALLBACK_LIMIT = 3_000

const STRIP_KEYS = new Set([
  "thoughtSignature",
  "thought_signature",
  "signature",
  "native",
  "providerOptions",
  "providerMetadata",
  "metadata",
])

const READ_ONLY_TOOLS = new Set(["read", "glob", "list", "ls"])
const MUTATION_TOOLS = new Set(["edit", "write", "patch", "apply_patch"])
const EXEC_TOOLS = new Set([
  "shell",
  "bash",
  "execute",
  "grep",
  "webfetch",
  "websearch",
  "websearch_auto",
  "google_search",
  "subagent",
  "task",
])

const PRIORITY_ARG_KEYS = [
  "path", "filePath", "file", "workdir", "command", "cmd", "code", "patchText", "patch", "diff",
  "oldString", "newString", "content", "url", "query", "pattern", "offset", "limit", "description",
]

const DECISION_REASONING_RE =
  /(root cause|decid|reject|instead|failed|cannot|must not|bug|issue|fix|avoid|because|tradeoff|constraint|原因|根因|改为|放弃|不能|避免|失败|冲突|误判)/i

const PROMPT = `SUMMARY OUTPUT FORMAT — this instruction replaces and overrides any template or formatting rules given earlier in this prompt (including the <template> block, if present). Ignore those; follow only the nine-section structure and rules below.

You are creating the continuation summary of the coding session provided earlier in this request. A recent portion of the transcript may accompany it. Make the summary self-contained. Maximize recall first, then stay precise and terse.

A prior summary may appear under <prior-summary>: merge it per the merge rules given earlier, carrying forward every still-relevant objective, constraint, decision, user directive, and pending item, with the newer conversation winning on conflicts. Drop only what is finished and no longer needed.

Review the conversation chronologically. Output the final summary and nothing else.

The summary MUST contain exactly these nine numbered sections, in this order:

## 1. Primary Request and Intent
All of the user's explicit requests and intents, in detail. Quote the user verbatim where exact wording matters.

## 2. Key Technical Concepts
Technologies, frameworks, protocols, file formats, and domain terms involved.

## 3. Files and Code Sections
Every file read, edited, or created that matters, most recent first. For each: full path, why it matters, and the key content verbatim (function signatures, config entries, commands).

## 4. Errors and Fixes
Every error with its exact message, root cause, and the fix applied; user feedback that corrected your approach.

## 5. Problem Solving
Problems solved and any ongoing troubleshooting state.

## 6. All User Messages
Every user message: paraphrase only trivial filler; keep instructions, constraints, and corrections as-is. These carry intent other sections can miss; never omit one.

## 7. Pending Tasks
Everything the user asked for that is not yet done.

## 8. Current Work
Precisely what was being worked on immediately before this summary, with file names, last verified state, and anything in flight.

## 9. Optional Next Step
The next step directly in line with the user's most recent request, including a verbatim quote from the most recent conversation showing exactly where work left off. If the work was concluded, state that and stop.

Rules:
- 用中文书写叙述；所有路径、命令、代码、报错原文、标识符、URL 一律逐字保留原语言。
- Preserve exact file paths, symbols, commands, error strings, and identifiers; never paraphrase them.
- Use terse bullets and code blocks; no filler.
- Keep every section, even if empty (write （无）).
- Do not mention the summarization process or that context was compacted.`

function log(line: string) {
  try {
    appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`)
  } catch {}
}

function clipHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text
  const headLen = Math.floor(limit * 0.65)
  const tailLen = Math.max(0, limit - headLen - 40)
  const omitted = text.length - headLen - tailLen
  if (tailLen <= 40) {
    return `${text.slice(0, limit)}\n[... ${text.length - limit} chars omitted]`.toWellFormed()
  }
  return `${text.slice(0, headLen)}\n[... ${omitted} chars omitted ...]\n${text.slice(text.length - tailLen)}`.toWellFormed()
}

function looksLikeBase64(value: string): boolean {
  if (value.length < 256) return false
  if (value.startsWith("data:") && value.includes(";base64,")) return true
  const sample = value.slice(0, 256)
  return /^[A-Za-z0-9+/=_-]+$/.test(sample)
}

function sanitizeText(text: string): string {
  if (!text) return ""
  return text.replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]{128,}/g, "[base64-data-omitted]")
}

function safeJson(value: any): string {
  try {
    return JSON.stringify(value, (key, val) => {
      if (STRIP_KEYS.has(key)) return undefined
      if (typeof val === "string" && looksLikeBase64(val)) {
        return `[binary:${val.length}B]`
      }
      return val
    })
  } catch {
    return String(value ?? "")
  }
}

function extractRawText(val: any): string {
  if (val == null) return ""
  if (typeof val === "string") return sanitizeText(val)
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return sanitizeText(item)
        if (item && typeof item === "object") {
          if (item.type === "image" || item.type === "file" || item.type === "media") {
            return `[${item.type}${item.filename ? `:${item.filename}` : ""}]`
          }
          if (typeof item.text === "string") return sanitizeText(item.text)
          if (typeof item.value === "string") return sanitizeText(item.value)
        }
        return safeJson(item)
      })
      .filter(Boolean)
      .join("\n")
  }
  if (typeof val === "object") {
    if (val.type === "content" && Array.isArray(val.value)) return extractRawText(val.value)
    if (val.type === "error") return extractRawText(val.value)
    if (val.error?.message) return [val.error.message, extractRawText(val.content)].filter(Boolean).join("\n")
    if (typeof val.value === "string") return sanitizeText(val.value)
    if (typeof val.text === "string") return sanitizeText(val.text)
    if (typeof val.content === "string") return sanitizeText(val.content)
  }
  return safeJson(val)
}

function looksLikeError(text: string): boolean {
  return /(error:|exception|traceback|exit code:?\s*[1-9]|failed|econnreset|timeout|HTTP\S*\s+[45]\d\d)/i.test(
    text.slice(0, 1500),
  )
}

function normalizeToolName(rawName: any): string {
  return String(rawName ?? "tool").trim().toLowerCase()
}

// Keep JSON arguments as JSON, including freeform tools' named code/patch fields.
// Clip values, never a serialized function call.
function trimInput(name: string, input: unknown, short = false): unknown {
  const limit = short ? OLD_CALL_FALLBACK_LIMIT : MUTATION_TOOLS.has(name) ? PATCH_LIMIT + 200
    : EXEC_TOOLS.has(name) ? EXEC_INPUT_LIMIT + 200 : GENERIC_INPUT_LIMIT
  if (typeof input === "string") return clipHeadTail(sanitizeText(input), limit)
  if (!input || typeof input !== "object") return input ?? {}
  if (Array.isArray(input)) {
    const json = safeJson(input)
    return json.length <= limit ? JSON.parse(json) : [clipHeadTail(json, limit)]
  }
  const args = input as Record<string, unknown>
  const picked: [string, unknown][] = []
  let room = limit
  for (const key of new Set([...PRIORITY_ARG_KEYS, ...Object.keys(args)])) {
    if (!Object.hasOwn(args, key) || STRIP_KEYS.has(key) || args[key] === undefined) continue
    const value = args[key]
    const available = room - key.length - 4
    if (available <= 0) continue
    const cap = key === "oldString" ? EDIT_OLD_LIMIT : key === "newString" ? EDIT_NEW_LIMIT
      : key === "content" ? WRITE_CONTENT_LIMIT : ["command", "cmd", "code"].includes(key) ? EXEC_INPUT_LIMIT
      : ["patchText", "patch", "diff"].includes(key) ? PATCH_LIMIT : 260
    const size = Math.min(available, cap)
    const raw = typeof value === "string" ? sanitizeText(value) : safeJson(value)
    if (raw.length > size && size < 64) continue
    const trimmed = raw.length > size ? clipHeadTail(raw, size)
      : typeof value === "string" ? raw : JSON.parse(raw)
    picked.push([key, trimmed])
    room = available - JSON.stringify(trimmed).length
    if (room <= 0) break
  }
  return Object.fromEntries(picked)
}

function formatToolOutput(toolName: string, rawOut: string, important: boolean, isRecentRead: boolean): string {
  if (!rawOut) return ""
  if (toolName === "subagent" || toolName === "task") return clipHeadTail(rawOut, SUBAGENT_OUTPUT_LIMIT)
  if (important) return clipHeadTail(rawOut, HIGH_VALUE_OUTPUT_LIMIT)
  // 可再生外部状态（磁盘读操作）：较早的只保留轻量指针，避免 400 万字冗余挤掉不可再生信息
  if (READ_ONLY_TOOLS.has(toolName)) {
    if (isRecentRead) {
      return clipHeadTail(rawOut, RECENT_READ_OUTPUT_LIMIT)
    }
    const lineCount = rawOut.split("\n").length
    return `[on disk: ${rawOut.length} chars, ${lineCount} lines — re-read file if needed]`
  }
  if (MUTATION_TOOLS.has(toolName)) {
    return clipHeadTail(rawOut, 600)
  }
  // 不可再生执行类工具（shell / execute / grep / webfetch 等）：高额度保真
  return clipHeadTail(rawOut, EXEC_OUTPUT_LIMIT)
}

const PRIORITY = { reasoning: -Infinity, read: 0, context: 1, exec: 2, change: 3, important: 4, system: Infinity }
type Kind = keyof typeof PRIORITY | "user" | "assistant" | "checkpoint"
type SessionWindow = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type RequestPart = SessionRequestMessage["content"][number]
type ToolCall = Extract<RequestPart, { type: "tool-call" }>

// One selectable unit: a text part, or an indivisible call/result pair.
// messageID keeps parallel calls and prose in their original assistant step.
interface Block<Text = string, Input = ToolCall["input"]> {
  kind: Kind
  text: Text
  messageID?: string
  call?: Pick<ToolCall, "id" | "name" | "namespace"> & { input: Input; failed: boolean }
}

function toolBlock(part: ToolCall, output: Extract<RequestPart, { type: "tool-result" }>, recent: boolean): Block {
  const name = normalizeToolName(part.name)
  const failed = output.result.type === "error"
  const raw = extractRawText(output.result)
  const important = failed || looksLikeError(raw) || name === "subagent" || name === "task"
  const kind = important ? "important" : READ_ONLY_TOOLS.has(name) ? "read" : MUTATION_TOOLS.has(name) ? "change" : "exec"
  const text = formatToolOutput(name, raw, important, recent)
  const call = { id: part.id, name: part.name, namespace: part.namespace, input: trimInput(name, part.input), failed }
  // Hosted tools require provider-specific proof. Keep their evidence as a
  // note, never replay a provider action as a local function invocation.
  if (part.providerExecuted || output.providerExecuted) return { kind, text: renderBlock({ kind, text, call }) }
  return { kind, text, call }
}

type Span = [start: number, end: number]
type IndexedBlock = Block<Span, Span>

// Use the same readable transcript for the writer and OC's pre-hook estimate.
// An optional index records exact UTF-16 ranges, never a second copy of the data.
function renderBlock({ kind, messageID, text, call }: Block, offset = 0, index?: IndexedBlock[]) {
  let prefix = kind === "user" ? "[User]: " : kind === "assistant" ? "[Assistant]: " : ""
  let ref: IndexedBlock["call"]
  if (call) {
    prefix = `[Tool call: ${call.name}]\n`
    const start = offset + prefix.length
    prefix += JSON.stringify(call.input)
    if (index) ref = { ...call, input: [start, offset + prefix.length] }
    prefix += `\n[Tool ${call.failed ? "error" : "result"}: ${call.name}]\n`
  }
  const start = offset + prefix.length
  index?.push({ kind, messageID, text: [start, start + text.length], call: ref })
  return prefix + text
}

function checkpointMetadata(blocks: Block[]) {
  const index: IndexedBlock[] = []
  let recent = ""
  for (const block of blocks) {
    if (recent) recent += "\n\n"
    recent += renderBlock(block, recent.length, index)
  }
  // A non-null keepID would cause history.ts to replace recent from raw history.
  return { keepID: null, recent, nineSection: { index } }
}

function nativeMessages(blocks: readonly Block[]) {
  const messages: SessionRequestMessage[] = []
  for (let i = 0; i < blocks.length;) {
    const { messageID: id } = blocks[i]
    const assistant = blocks[i].kind === "assistant" || !!blocks[i].call
    const content: Extract<SessionRequestMessage, { role: "assistant" }>["content"][number][] = []
    const results: SessionRequestMessage[] = []
    do {
      const { call, text } = blocks[i++]
      if (!call) {
        content.push({ type: "text", text })
        continue
      }
      const common = { id: call.id, name: call.name, namespace: call.namespace }
      content.push({ type: "tool-call", ...common, input: call.input })
      results.push({ role: "tool", content: [{
        type: "tool-result", ...common, result: { type: call.failed ? "error" : "text", value: text },
      }] })
    } while (id && i < blocks.length && blocks[i].messageID === id
      && (blocks[i].kind === "assistant" || !!blocks[i].call) === assistant)
    if (assistant) messages.push({ id, role: "assistant", content }, ...results)
    else messages.push({ id, role: "user", content: content.filter(p => p.type === "text") })
  }
  return messages
}

// Import a host keepID text checkpoint once, at its next compaction.
function hostTextCheckpoint(recent: string): Block[] {
  if (!recent) return []
  return recent
    .split(/\n\n(?=\[(?:User|Assistant|Synthetic context|Shell)\]: )|\n{1,2}(?=\[Assistant tool call\]: )/)
    .map(text => {
      if (text.startsWith("[User]: ")) return { kind: "user", text: text.replace(/^\[User\]: /, "") }
      if (text.startsWith("[Assistant]: ")) return { kind: "assistant", text: text.replace(/^\[Assistant\]: /, "") }
      return { kind: "context", text }
    })
}

interface Tail {
  blocks: Block[]
  cost: number
}

function checkpointBlocks(metadata?: Record<string, unknown>): Block[] | undefined {
  const saved = metadata?.nineSection as { index?: IndexedBlock[] } | undefined
  if (!saved || !Array.isArray(saved.index)) return
  const recent = metadata?.recent
  let previous = 0
  function read([start, end]: Span) {
    if (typeof recent !== "string" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < previous || end < start || end > recent.length) throw new Error("invalid nine-section span")
    previous = end
    return recent.slice(start, end)
  }
  const blocks = saved.index.map(({ call, text, ...part }) => {
    const tool = call && { ...call, input: JSON.parse(read(call.input)) }
    return { ...part, call: tool, text: read(text) }
  })
  if (!blocks.every(b => b && typeof b.text === "string"
      && (b.messageID === undefined || typeof b.messageID === "string")
      && ["user", "assistant", "read", "context", "exec", "change", "important"].includes(b.kind)
      && (!b.call || (typeof b.call.id === "string" && b.call.id && typeof b.call.name === "string"
        && typeof b.call.failed === "boolean" && "input" in b.call)))) throw new Error("invalid nine-section history")
  if (typeof recent !== "string" || previous !== recent.length)
    throw new Error("incomplete nine-section index")
  return blocks
}

// Remove only the exact section OC added, including when the conversation
// itself quotes checkpoint tags. Preserve any host job notices after it.
function withoutRecent(header: string, recent: unknown) {
  if (typeof recent !== "string" || !recent) return header
  const section = `\n\n<recent-context>\n${recent}\n</recent-context>`
  const at = header.lastIndexOf(section)
  if (at < 0) throw new Error("missing checkpoint recent-context")
  return header.slice(0, at) + header.slice(at + section.length)
}

function prepareTranscript(messages: SessionCompaction["messages"], current: SessionWindow) {
  const stored = new Map<string, SessionWindow[number]>(current.map(m => [m.id, m]))
  const entries: Block[] = []
  // A background precomputation ends BEFORE an already completed response.
  // Only the host knows the suffix that will exist when that summary lands.
  const ids = new Set(messages.map(m => m.id))
  const end = current.findLastIndex(m => ids.has(m.id))
  const partial = current.slice(end + 1).some(m => m.type === "assistant" && m.tokens && m.content.length)

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const source = message.id ? stored.get(message.id) : undefined
    if (source?.type === "compaction" && source.status === "completed" && !source.native?.messages) {
      const kept = source.metadata?.recent
      const header = message.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n")
      entries.push({ kind: "checkpoint", text: withoutRecent(header, kept) })
      const blocks = checkpointBlocks(source.metadata)
      if (blocks) entries.push(...blocks)
      else if (typeof kept === "string") entries.push(...hostTextCheckpoint(kept))
      continue
    }
    if (source?.type === "shell") {
      const output = sanitizeText(source.output?.output ?? "")
      const important = looksLikeError(output)
      entries.push({ kind: important ? "important" : "exec", messageID: source.id,
        text: `[User shell]: ${clipHeadTail(source.command, EXEC_INPUT_LIMIT)}\n${formatToolOutput("shell", output, important, true)}` })
      continue
    }

    // OC lowers a parallel step to one assistant message followed by local
    // results. Restore pairs by ID at the original positions of the calls.
    const parts: RequestPart[] = [...message.content]
    if (message.role === "assistant") {
      while (messages[i + 1]?.role === "tool") parts.push(...messages[++i].content)
    }
    const results = new Map(parts.flatMap(p => p.type === "tool-result" ? [[p.id, p] as const] : []))
    const messageID = message.id
    const hasText = parts.some(p => p.type === "text" && p.text)
    for (const part of parts) {
      if (part.type === "tool-call") {
        const result = results.get(part.id)
        if (!part.id || !result || result.name !== part.name) continue
        results.delete(part.id)
        entries.push({ messageID, ...toolBlock(part, result, i >= messages.length - RECENT_READ_COUNT) })
      } else if (part.type === "reasoning" && !hasText && DECISION_REASONING_RE.test(part.text)) {
        entries.push({ kind: "reasoning", text: `[Reasoning note] ${clipHeadTail(sanitizeText(part.text), REASONING_NOTE_LIMIT)}` })
      } else if (part.type === "media") {
        entries.push({ messageID, kind: "context", text: `[Attachment: ${part.filename ?? "media"}]` })
      } else if (part.type === "text" && part.text) {
        const text = sanitizeText(part.text)
        if (message.role === "assistant") entries.push({ messageID, kind: "assistant", text })
        else if (message.role === "system") entries.push({ kind: "system", text: `[System update]: ${text}` })
        else if (source?.type === "synthetic" || source?.type === "skill" || source?.type === "location-switched"
          || (source?.type === "user" && (source.files?.length || source.skills?.length) && part.text !== source.text)) {
          const background = text.includes("<background-result")
          const backgroundSubagent = background && /<background-result\b[^>]*\bkind="subagent"/.test(text)
          entries.push({ messageID, kind: background ? "important" : "context",
            text: `[Synthetic context]: ${background ? clipHeadTail(text, backgroundSubagent ? SUBAGENT_OUTPUT_LIMIT : HIGH_VALUE_OUTPUT_LIMIT) : text}` })
        } else entries.push({ messageID, kind: "user", text })
      }
    }
  }
  return { entries, partial }
}

// Count the actual role, content, argument and result envelopes. Charging each
// part separately slightly overestimates a step with multiple parallel calls.
function wireCost({ role, content }: SessionRequestMessage) {
  return tokens(JSON.stringify({ role, content })) + 6
}

function blockCost(block: Block) {
  return nativeMessages([block]).reduce((n, m) => n + wireCost(m), 0)
}

// Work on independent copies for the writer and the answer. Reductions are
// by importance, oldest first within a tier. Emission is always chronological.
function fitTranscript(entries: Block[], budget: number, target: "writer" | "answer"): Tail {
  const measure = target === "writer" ? (b: Block) => tokens(renderBlock(b) + "\n\n") : blockCost
  let rows = entries
    .filter(p => target === "writer" || !["checkpoint", "system", "reasoning"].includes(p.kind))
    .map(p => ({ ...p, cost: measure(p) }))
  // Keep the longest contiguous dialogue suffix first, reserving an elastic
  // floor (up to 20% of budget, only for newer non-read tools already inside
  // the kept suffix) so ancient dialogue cannot crowd out just-finished CLI
  // or edit evidence without ever wasting space on tools that get sliced off.
  if (target === "answer") {
    const toolFloor = Math.floor(budget * TOOL_FLOOR_SHARE)
    let used = 0
    let first = rows.length
    let keptToolCost = 0
    let keptTools = 0
    let pendingToolCost = 0
    let pendingTools = 0
    const commitPending = () => {
      if (!pendingTools) return
      const take = Math.min(pendingTools, RECENT_KEEP_COUNT - keptTools)
      if (take > 0) {
        keptToolCost += pendingToolCost
        keptTools += take
      }
      pendingToolCost = 0
      pendingTools = 0
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (row.kind !== "user" && row.kind !== "assistant") {
        if (keptTools + pendingTools < RECENT_KEEP_COUNT
          && (row.kind === "important" || row.kind === "change" || row.kind === "exec")) {
          pendingToolCost += row.cost
          pendingTools++
        }
        continue
      }
      if (first === rows.length) {
        if (row.cost > budget) {
          const text = fitText(row.text, budget, s => measure({ ...row, text: s }))
          if (!text) return { blocks: [], cost: 0 }
          const block = { kind: row.kind, messageID: row.messageID, text }
          return { blocks: [block], cost: measure(block) }
        }
        used += row.cost
        first = i
        commitPending()
        continue
      }
      const reserved = Math.min(toolFloor, keptToolCost)
      if (used + row.cost > budget - reserved) {
        rows = rows.slice(first)
        break
      }
      used += row.cost
      first = i
      commitPending()
    }
  }
  let total = rows.reduce((sum, row) => sum + row.cost, 0)
  const replace = (row: typeof rows[number], block?: Block) => {
    const cost = block ? measure(block) : 0
    if (cost >= row.cost) return
    total += cost - row.cost
    Object.assign(row, block, { cost })
  }

  // Age evidence so old errors don't crowd out today's results indefinitely.
  // Even the highest-value tool result yields to visible dialogue.
  const tiers = new Map<number, typeof rows>()
  let newer = 0
  for (const row of rows.toReversed()) {
    if (row.kind === "user" || row.kind === "assistant" || row.kind === "checkpoint") continue
    const priority = PRIORITY[row.kind] - Math.floor(newer / RECENT_KEEP_COUNT)
    if (row.kind !== "reasoning" && row.kind !== "system") newer++
    const tier = tiers.get(priority) ?? []
    tier.push(row)
    tiers.set(priority, tier)
  }
  for (const priority of [...tiers.keys()].sort((a, b) => a - b)) {
    if (total <= budget) break
    const tier = tiers.get(priority)!.reverse()
    for (const row of tier) {
      if (total <= budget) break
      if (!row.call) continue
      const input = trimInput(normalizeToolName(row.call.name), row.call.input, true)
      replace(row, { ...row, call: { ...row.call, input }, text: clipHeadTail(row.text, OLD_TOOL_FALLBACK_LIMIT) })
    }
    for (const row of tier) {
      if (total <= budget) break
      replace(row)
    }
  }
  if (total > budget && target === "writer") {
    const old = rows.slice(0, Math.max(0, rows.length - RECENT_KEEP_COUNT)).filter(r => r.kind === "assistant")
    for (const row of old) {
      if (total <= budget) break
      replace(row, { ...row, text: clipHeadTail(row.text, OLD_ASSISTANT_FALLBACK_LIMIT) })
    }
    for (const row of old) {
      if (total <= budget) break
      replace(row)
    }
  }
  return { blocks: rows.filter(row => row.cost).map(({ cost, ...block }) => block), cost: total }
}

function summaryInput(entries: Block[], budget: number) {
  const { blocks, cost } = fitTranscript(entries, budget, "writer")
  const text = blocks.map(b => renderBlock(b)).join("\n\n")
  return cost > budget ? fitText(text, budget, tokens) : text
}

function fitText(text: string, budget: number, measure: (s: string) => number) {
  if (budget <= 0) return ""
  if (measure(text) <= budget) return text
  let low = 0, high = text.length
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (measure(clipHeadTail(text, mid)) <= budget) low = mid
    else high = mid
  }
  return low ? clipHeadTail(text, low) : ""
}

function answerBudget(event: SessionCompaction, window: number, header: number) {
  const target = Math.floor(window * CHECKPOINT_SHARE)
  const system = event.system.reduce((n, part) => n + tokens(part.text) + 6, 0)
  const overhead = system + tokens(JSON.stringify(event.tools)) + header + REQUEST_RESERVE
  return { target, overhead, room: Math.max(0, target - overhead) }
}

// OC 2.5.1 can carry a summary across models, but not native.messages. The
// host has already counted recent. Only change its representation here.
function replayCheckpoint(event: SessionContext) {
  const at = event.messages.findIndex(m => m.role !== "system")
  const head = event.messages[at]
  if (head?.role !== "user" || !head.metadata?.nineSection || head.content[0]?.type !== "text"
    || !head.content[0].text.startsWith("<conversation-checkpoint>")) return
  try {
    const blocks = checkpointBlocks(head.metadata)
    if (!blocks?.length) return
    const first = head.content[0]
    const text = withoutRecent(first.text, head.metadata.recent)
    const content = [{ ...first, text }, ...head.content.slice(1)]
    const expanded = nativeMessages(blocks)
    event.messages.splice(at, 1, {
      id: head.id, role: head.role, content, metadata: { nineSectionExpanded: expanded.length },
    }, ...expanded)
  } catch (error) {
    log(`history replay unavailable, keeping host checkpoint: ${String(error)} session=${event.sessionID}`)
  }
}

function isContextOverflowError(error: any): boolean {
  const msg = String(error?.message ?? error ?? "")
  return /maximum context length|context_length|too many tokens|prompt is too long|exceeds.*limit|token limit/i.test(
    msg,
  )
}

export default Plugin.define({
  id: "compaction.nine-section",
  async setup(ctx) {
    await ctx.session.hook("context", replayCheckpoint)
    await ctx.session.hook("generate", replayCheckpoint)
    await ctx.session.hook("compaction", async (event) => {
      log(`hook fired, session=${event.sessionID}`)

      try {
        if (!Array.isArray(event.messages) || event.messages.length === 0) {
          throw new Error("empty transcript")
        }

        const instruction = `${PROMPT}

The conversation above is complete. Do not continue it, quote it, or repeat the last assistant message. Write a summary of it.
Your output must start with "## 1. Primary Request and Intent" and contain all nine numbered sections. Output only the Markdown summary.`

        const { sessionID } = event
        const [catalog, current] = await Promise.all([ctx.model.list(), ctx.session.context({ sessionID })])
        const writer = limits(catalog.data, event.model)
        if (!writer) throw new Error("missing summary model limits")
        const { entries, partial } = prepareTranscript(event.messages, current)
        if (!entries.length) throw new Error("no renderable messages")
        const budget = Math.floor(inputWindow(writer) * .70) - tokens(instruction) - 256
        if (budget <= 0) throw new Error("insufficient summary model context")
        const runWithBudget = async (transcript: string) => {
          log(
            `rendered transcript: msgs=${event.messages.length} chars=${transcript.length} session=${sessionID}`,
          )

          const generate = async (instructions: string) => {
            const generated = await ctx.experimental.generate.text({
              model: event.model,
              prompt: `<conversation>\n${transcript}\n</conversation>\n\n${instructions}`,
            })
            const text = generated.text
            const end = text.lastIndexOf("</analysis>")
            return (end < 0 ? text : text.slice(end + "</analysis>".length)).trim()
          }

          let summary = await generate(instruction)
          const valid = (value: string) => value.includes("## 1.") && value.includes("## 9.")
          if (!valid(summary)) {
            log(`first summary was not nine-section, retrying: chars=${summary.length}`)
            summary = await generate(`The previous attempt returned the wrong text. Do not repeat or continue the last assistant message. Analyze the conversation above, then output exactly the nine-section continuation summary requested below.

${instruction}`)
          }
          if (!summary) throw new Error("empty summary")
          if (!valid(summary)) throw new Error("model did not return the nine-section summary")

          return summary
        }

        const regular = summaryInput(entries, budget)
        let summary: string
        try {
          summary = await runWithBudget(regular)
        } catch (firstError: any) {
          if (!isContextOverflowError(firstError)) throw firstError
          const smaller = Math.floor(tokens(regular) / 2)
          log(`summary overflow; retrying with ${smaller} tokens session=${sessionID}`)
          summary = await runWithBudget(summaryInput(entries, smaller))
        }

        event.result = { summary }
        log(`custom summary generated, chars=${summary.length}, session=${sessionID}`)
        if (partial) {
          log(`partial transcript, preserving the host's live suffix session=${sessionID}`)
          return
        }

        // event.model is the writer. Re-read the session selection after the
        // summary has landed, including any switch while it was being written.
        const { model } = await ctx.session.get({ sessionID })
        const answer = model && limits(catalog.data, model)
        if (!answer) throw new Error("missing answer model limits")
        // Include OC's checkpoint wrapper in the one-time selection budget.
        const { target, overhead, room } = answerBudget(event, inputWindow(answer), tokens(JSON.stringify(summary)) + 96)
        const tail = fitTranscript(entries, room, "answer")
        event.result.metadata = checkpointMetadata(tail.blocks)
        const counts = (kind: Kind) => `${tail.blocks.filter(p => p.kind === kind).length}/${entries.filter(p => p.kind === kind).length}`
        log(`checkpoint model=${model.providerID}/${model.id} target=${target} overhead=${overhead} recent=${tail.cost} users=${counts("user")} assistant=${counts("assistant")} session=${sessionID}`)
      } catch (error: any) {
        if (event.result?.summary) {
          log(`custom recent unavailable, keeping host suffix: ${error?.message ?? String(error)} session=${event.sessionID}`)
          return
        }
        event.system.push({ type: "text", text: PROMPT })
        event.options.maxTokens = 131072
        log(`custom summary failed, falling back to default: ${error?.message ?? String(error)}`)
      }
    })
  },
})

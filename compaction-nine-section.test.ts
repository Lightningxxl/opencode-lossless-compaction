import { expect, test } from "bun:test"
import { messageCost, tokens } from "./budget.ts"
import plugin from "./compaction-nine-section.ts"

const writer = { providerID: "writer", id: "model" }
const answer = { providerID: "answer", id: "model" }
const other = { providerID: "other", id: "small" }
const text = (text: string) => ({ type: "text", text })
const user = (id: string, s: string) => ({ id, role: "user", content: [text(s)] })
const assistant = (id: string, ...content: unknown[]) => ({ id, role: "assistant", content })
const call = (id: string, name: string, input: unknown) => ({ type: "tool-call", id, name, input })
const result = (id: string, name: string, value: string) => ({
  role: "tool", content: [{ type: "tool-result", id, name, result: { type: "text", value } }],
})

async function compact(messages: unknown[], {
  current = [] as unknown[], input = 272_000, writerWindow = 1_048_576, system = "", tool = "", extra = "",
} = {}) {
  type Hook = (event: any) => Promise<void>
  const hooks = new Map<string, Hook[]>()
  const run = async (kind: string, event: any) => {
    for (const hook of hooks.get(kind) ?? []) await hook(event)
  }
  let prompt = "", catalogReads = 0
  const summary = `## 1. Intent\n${extra}\n## 9. Next`
  const dispose = await plugin.setup({
    session: {
      hook: (kind: string, cb: Hook) => { hooks.set(kind, [...hooks.get(kind) ?? [], cb]) },
      context: async () => current,
      get: async () => ({ model: answer }),
    },
    model: { list: async () => {
      catalogReads++
      return { data: [
        { ...writer, limit: { context: writerWindow, output: 2048 } },
        { ...answer, limit: { context: 400_000, input, output: 128_000 } },
      ] }
    } },
    experimental: { generate: { text: async (req: { prompt: string }) => {
      prompt = req.prompt
      return { text: summary }
    } } },
  } as any)
  const event = {
    sessionID: "test-checkpoint", model: writer, messages, options: {}, system: [text(system)],
    tools: { read: { description: tool, input: {} } },
    result: undefined as { summary: string; metadata?: Record<string, unknown> } | undefined,
  }
  try {
    await run("compaction", event)
    expect(event.result?.summary).toBe(summary)
    const metadata = JSON.parse(JSON.stringify(event.result)).metadata
    const checkpoint = { type: "compaction", id: "c", status: "completed", summary, metadata }
    // OC 2.5.1 builds this message before estimating input and running context hooks.
    const open = `<conversation-checkpoint>\n<summary>${summary}</summary>`
    const suffix = "\n\n<background-jobs>new notice</background-jobs>\n</conversation-checkpoint>"
    const kept = metadata?.recent ? `\n\n<recent-context>\n${metadata.recent}\n</recent-context>` : ""
    const head = { ...user("c", open + kept + suffix), metadata }
    const live = user("live", "继续工作")
    const reads = catalogReads
    const dispatch = async (model: typeof answer, kind: string) => {
      const req = { ...event, model, messages: [structuredClone(head), live] as any[] }
      await run(kind, req)
      const before = structuredClone(req.messages)
      await run(kind, req)
      expect(req.messages).toEqual(before)
      expect(req.messages[0].content).toEqual([text(open + suffix)])
      expect(req.messages.at(-1)).toEqual(live)
      return req.messages.slice(1, -1)
    }
    const recent = await dispatch(answer, "context")
    for (const kind of ["context", "generate"]) expect(await dispatch(other, kind)).toEqual(recent)
    expect(catalogReads).toBe(reads)
    return { prompt, metadata, recent, checkpoint, head, header: user("c", open + suffix) }
  } finally {
    if (dispose) await dispose()
  }
}

test("one tool trim feeds both prompts, with full interleaved dialogue and no hidden reasoning in recent", async () => {
  const request = "  开头\n" + " user".repeat(5000) + " 用户结尾  "
  const reply = " assistant".repeat(2000) + " 回复结尾"
  const output = "START" + "a ".repeat(1400) + "DROP-ME" + "b ".repeat(1400) + "END"
  const { prompt, metadata, recent } = await compact([
    user("first", request), assistant("a", text(reply), call("1", "shell", { command: "test" })),
    result("1", "shell", output), assistant("b", { type: "reasoning", text: "because PRIVATE" }, text("已核对")),
    user("last", "继续"),
  ])
  expect(metadata?.keepID).toBeNull()
  expect(metadata.recent).toContain("用户结尾")
  expect(metadata.recent).toContain("回复结尾")
  expect(metadata.recent).toContain('{"command":"test"}')
  expect(metadata.recent).toContain("START")
  expect(metadata.recent).not.toMatch(/DROP-ME|PRIVATE/)
  expect(JSON.stringify(metadata.nineSection)).not.toMatch(/用户结尾|回复结尾|START|command/)
  expect(metadata.nineSection).not.toHaveProperty("blocks")
  expect(metadata).not.toHaveProperty("recentParts")
  for (const s of [prompt, JSON.stringify(recent)]) {
    expect(s).not.toContain("DROP-ME")
    expect(s).not.toContain("PRIVATE")
  }
  expect(prompt).toContain(request)
  expect(prompt).toContain(reply)
  const excerpt = recent[2].content[0].result.value
  expect(excerpt).toMatch(/^START.*omitted.*END$/s)
  expect(prompt).toContain(excerpt)
  expect(recent).toEqual([
    user("first", request), assistant("a", text(reply), call("1", "shell", { command: "test" })),
    result("1", "shell", excerpt), assistant("b", text("已核对")), user("last", "继续"),
  ])
})

test("30% of answer input includes system, tools, summary and reserve; never skip past a block", async () => {
  const messages = [user("old", "old"), assistant("a", text(" assistant".repeat(2000))), user("new", " user".repeat(2000))]
  const settings = { input: 20_500, system: " setup".repeat(400), tool: " tool".repeat(400), extra: " summary".repeat(400) }
  const limited = await compact(messages, settings)
  expect(limited.recent).toEqual(messages.slice(-1))
  for (const change of [{ input: 30_000 }, { system: "" }, { tool: "" }, { extra: "" }]) {
    const wider = await compact(messages, { ...settings, ...change })
    expect(wider.recent).toEqual(messages)
  }
  const exhausted = await compact(messages, { ...settings, input: 4000 })
  expect(exhausted.recent).toEqual([])
})

test("all dialogue wins over even a failed call, and older errors win over newer reads", async () => {
  const body = " assistant".repeat(1050)
  const messages = [user("old", "earlier"), assistant("a", text(body), call("a", "shell", { command: "old" }),
    call("b", "read", { path: "new" })),
    result("b", "read", " read".repeat(250)),
    { role: "tool", content: [{ type: "tool-result", name: "shell", id: "a",
      result: { type: "error", value: { error: { message: "EXIT" + " bad".repeat(270) } } } }] },
    user("latest", "last")]
  const tight = await compact(messages, { input: 7700 })
  expect(tight.recent).toEqual([user("old", "earlier"), assistant("a", text(body)), user("latest", "last")])
  const medium = await compact(messages, { input: 8900 })
  expect(medium.recent[1]).toEqual(assistant("a", text(body), call("a", "shell", { command: "old" })))
  expect(medium.recent[2].content[0]).toMatchObject({ id: "a", name: "shell", result: { type: "error" } })
  expect(medium.recent[2].content[0].result.value).toStartWith("EXIT")
  expect(JSON.stringify(medium.recent)).not.toContain("read")
  const full = await compact(messages)
  expect(full.recent[1]).toEqual(messages[1])
  expect(full.recent.slice(2, 4).map(m => m.content[0].id)).toEqual(["a", "b"])
  expect(tight.prompt).toBe(full.prompt)
})

test("keep freeform input fields and complete pairs only, without provider proof or private state", async () => {
  const patchText = "*** Begin Patch\n" + " remove ".repeat(500) + "*** End Patch"
  const { recent, prompt } = await compact([
    user("u", "修复"),
    assistant("a",
      { ...call("patch-id", "patch", { patchText }), native: { itemId: "PRIVATE" } },
      call("missing", "shell", { command: "unfinished" }),
      call("bad", "shell", {})),
    result("bad", "read", "wrong tool"), result("orphan", "shell", "orphan"), result("patch-id", "patch", ""),
    assistant("done", text("完成")),
  ])
  const excerpt = recent[1].content[0].input.patchText
  expect(excerpt).toMatch(/^\*\*\* Begin Patch.*omitted.*\*\*\* End Patch$/s)
  expect(prompt).toContain(JSON.stringify({ patchText: excerpt }))
  expect(recent).toEqual([
    user("u", "修复"), assistant("a", call("patch-id", "patch", { patchText: excerpt })),
    result("patch-id", "patch", ""), assistant("done", text("完成")),
  ])
})

test("the 30% budget charges native framing and both copies of each parallel call ID", async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `call_${i}_e29b28e432c95444aa03`)
  const messages = [user("u", "问题"), assistant("a", text("检查"), ...ids.map(id => call(id, "shell", {}))),
    ...ids.map(id => result(id, "shell", "")), assistant("end", text("结论"))]
  const { recent, header } = await compact(messages, { input: 8_000 })
  const calls = recent[1].content.slice(1).map((p: any) => p.id)
  expect(calls.length).toBeGreaterThan(0)
  expect(calls.length).toBeLessThan(ids.length)
  expect(calls).toEqual(ids.slice(-calls.length))
  expect(recent.slice(2, -1).map(m => m.content[0].id)).toEqual(calls)
  expect(messageCost([header, ...recent]) + 1024).toBeLessThanOrEqual(2400)
})

test("OC can see the full checkpoint before the hook; replay only changes its representation", async () => {
  const body = "跨窗口 🔧\n\n<recent-context>\n[Assistant]: quoted\n</recent-context>\n" + " evidence".repeat(5500)
  const messages = [user("u", body), assistant("a", text("核对"), call("x", "shell", { command: "echo 🎯" })),
    result("x", "shell", "🎯"), assistant("done", text("完成"))]
  const { head, header, recent } = await compact(messages)
  const estimate = (content: string) => Math.round(content.length / 4)
  const ceiling = 8_000 * 0.85
  expect(estimate(header.content[0].text)).toBeLessThan(ceiling)
  expect(estimate(head.content[0].text)).toBeGreaterThan(ceiling)
  expect(head.content[0].text.split(body)).toHaveLength(2)
  expect(recent).toEqual(messages)
})

test("repeat compaction carries a bounded suffix across the checkpoint without re-embedding the old summary", async () => {
  const quote = "原话中包含\n\n[Assistant]: 引文"
  const turn = [assistant("a", text("答复"), call("t", "shell", { command: "pwd" })), result("t", "shell", "/work"), user("b", quote)]
  const first = await compact([user("u", " old".repeat(3000)), ...turn], { extra: "OLD" })
  expect(first.recent).toHaveLength(turn.length + 1)
  const next = await compact([first.head, user("new", "新消息")], { current: [first.checkpoint], input: 8000 })
  expect(next.prompt.split("OLD")).toHaveLength(2)
  expect(next.prompt.split(quote)).toHaveLength(2)
  expect(next.recent).toEqual([...turn, user("new", "新消息")])
  expect(JSON.stringify(next.recent)).not.toContain("OLD")
  expect(next.metadata.recent).not.toContain("<recent-context>")
  expect(next.prompt.split("/work")).toHaveLength(2)
})

test("the last inline checkpoint stays readable until its first indexed compaction", async () => {
  const metadata = { keepID: null, nineSection: { cost: 123, blocks: [
    { messageID: "u", kind: "user", text: "保留我" },
    { messageID: "a", kind: "exec", text: "旧回执", call: { name: "shell", id: "t", input: { command: "pwd" }, failed: false } },
  ] } }
  const prev = { ...user("c", "<conversation-checkpoint>旧摘要</conversation-checkpoint>"), metadata }
  const expected = [user("u", "保留我"), assistant("a", call("t", "shell", { command: "pwd" })), result("t", "shell", "旧回执")]
  const current = [{ id: "c", type: "compaction", status: "completed", metadata }]
  const next = await compact([prev, user("new", "继续")], { current })
  expect(next.recent).toEqual([...expected, user("new", "继续")])
  expect(next.metadata.recent).toContain("旧回执")
  expect(next.metadata.nineSection).not.toHaveProperty("blocks")
  expect(next.metadata.nineSection.index).toHaveLength(3)
})

test("the previous host tail yields its tool payload before either old or new dialogue", async () => {
  const recent = `[User]: FIRST\n\n[Assistant]: ANSWER\n[Assistant tool call]: shell({})\n[Tool result]: ${" a".repeat(3000)}`
  const current = [{ type: "compaction", id: "c", status: "completed", metadata: { keepID: "old", recent } }]
  const previous = `<conversation-checkpoint>\n<summary>OLD</summary>\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`
  const next = await compact([user("c", previous), user("new", "LAST")], { current, input: 8000 })
  expect(next.recent.map(m => [m.role, m.content[0].text])).toEqual([["user", "FIRST"], ["assistant", "ANSWER"], ["user", "LAST"]])
})

test("the indexed text checkpoint migrates once without turning quoted labels into roles or inventing tool IDs", async () => {
  const quote = "要求\n\n[Assistant]: 引文"
  const old = `[User]: ${quote}`
  const note = "[Tool call: shell]\ncommand=pwd\n[Tool result: shell]\n/home"
  const recent = `${old}\n\n${note}`
  const metadata = { keepID: null, recent, recentParts: [["user", old.length, 0], ["exec", note.length, 30]] }
  const current = [{ type: "compaction", id: "c", status: "completed", metadata }]
  const previous = `<conversation-checkpoint>\n<summary>OLD</summary>\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`
  const next = await compact([user("c", previous), user("new", "LAST")], { current })
  expect(next.prompt.split(quote)).toHaveLength(2)
  expect(next.recent[0].content).toEqual([text(quote)])
  expect(next.recent.map(m => m.role)).toEqual(["user", "user", "user"])
  expect(next.metadata).not.toHaveProperty("recentParts")
})

test("old errors eventually yield to fresh tool results; repeated compaction still protects verbatim text", async () => {
  const messages: unknown[] = [user("first", "原始要求"), assistant("a", call("old", "shell", {})),
    result("old", "shell", "Error: prior failure")]
  for (let i = 0; i < 65; i++) {
    const id = `call-${i}`
    messages.push(assistant(`a${i}`, call(id, "shell", { command: id })), result(id, "shell", " ok".repeat(100)))
  }
  messages.push(assistant("last", text("完成")))
  const first = await compact(messages)
  const next = await compact([first.head, user("new", "新要求")], { current: [first.checkpoint], input: 8000 })
  expect(next.recent[0]).toEqual(messages[0])
  expect(JSON.stringify(next.recent)).not.toContain("prior failure")
  expect(next.recent.slice(-4)).toEqual([...messages.slice(-3), user("new", "新要求")])
})

test("writer pressure is independent; only an oversized newest message is excerpted for the answer", async () => {
  const body = "开头" + " user".repeat(12_000) + "结尾"
  const messages = [user("u", body)]
  const smallWriter = await compact(messages, { writerWindow: 8000 })
  expect(tokens(smallWriter.prompt)).toBeLessThan(5600)
  expect(smallWriter.recent).toEqual(messages)
  const smallAnswer = await compact(messages, { input: 8000 })
  expect(smallAnswer.prompt).toContain(body)
  expect(smallAnswer.recent[0].content[0].text).toStartWith("开头")
  expect(smallAnswer.recent[0].content[0].text).toEndWith("结尾")
  expect(messageCost(smallAnswer.recent)).toBeLessThan(1400)
})

test("precomputed prefixes leave later, unseen replies to the host", async () => {
  const current = [{ id: "u", type: "user" }, { id: "a", type: "assistant", tokens: {}, content: [text("live")] }]
  const { metadata } = await compact([user("u", "query")], { current })
  expect(metadata).toBeUndefined()
})

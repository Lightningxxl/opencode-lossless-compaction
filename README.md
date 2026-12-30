# opencode-lossless-compaction

[中文文档](README.zh-CN.md)

An OpenCode V2 server plugin (`compaction.nine-section`, verified on OpenCode 2.5.1) that replaces default compaction with a structured **nine-section summary** plus a **cross-model, native multi-turn recent tail** budgeted to **30% of the answering model's input window**.

## Why

In long, tool-heavy coding sessions, default compaction tends to lose early user constraints and let a few large tool outputs push dialogue out of the retained tail—or flatten recent turns into a single `user` text block.

This plugin fixes that with three design principles:

1. **Dialogue first, with a 20% elastic tool floor**: When selecting the post-compaction tail (30% of the answering model's input window, minus system prompt, tool definitions, summary header, and a 1,024-token reserve), the plugin preserves the longest contiguous suffix of verbatim `user` and `assistant` prose while reserving up to 20% of the tail budget (on demand, only when newer non-read tools exist) so ancient dialogue cannot crowd out just-finished CLI/edit/subagent evidence. Remaining space goes to paired `tool-call` / `tool-result` blocks by priority and recency.
2. **All history selection happens only at formal compaction**: Selected recent history is written to OpenCode's host-visible `metadata.recent` (with `metadata.keepID: null`) alongside a UTF-16 span index in `metadata.nineSection.index`. When switching models, OpenCode accurately counts the retained tail and triggers auto-compaction normally.
3. **Pure format replay on requests**: The `context` and `generate` hooks strip the flattened `<recent-context>` text from the checkpoint header and restore the indexed blocks as native `user` / `assistant` (`tool-call`) / `tool` (`tool-result`) turns—with zero model-catalog lookups, zero re-budgeting, and zero re-trimming.

## Execution Flow

```text
OpenCode loads window: summary header + metadata.recent + post-compaction messages
  ↓
OpenCode estimates input for current model and checks auto-compaction threshold
  ├─ Triggered → generate 9-section summary → pick 30% recent tail → write checkpoint → reload
  └─ Skipped   → replayCheckpoint() restores recent text into native multi-turn messages → send
```

## Budgeting & Tool Prioritization

| Purpose | Model | Budget Formula |
|---|---|---|
| 9-section summary input | `event.model` (compaction model) | `floor(inputWindow × 0.70) − prompt − 256` |
| Retained recent tail | Active session model (`ctx.session.get()`) | `max(0, floor(inputWindow × 0.30) − system − tools − summaryHeader − 1,024)` |

Token estimation uses `gpt-tokenizer` (`o200k_base`) via [`budget.ts`](budget.ts).

### Tool Trimming & Priority Tiers

| Tool / Record Type | Initial Trim Target (chars) | Base Priority |
|---|---|---:|
| Subagent reports (`subagent`, `task`, `<background-result kind="subagent">`) | 16,000 (head + tail) | 4 |
| Errors and background shell results | 4,500 (head + tail) | 4 |
| Mutations (`edit`, `write`, `patch`, `apply_patch`) | 600 | 3 |
| Execution (`shell`, `bash`, `execute`, `grep`, `webfetch`, etc.) | 3,000 | 2 |
| Synthetic context / attachment placeholders | Summary note | 1 |
| Read-only (`read`, `glob`, `list`, `ls`) | 1,000 for latest 10; file pointer for older | 0 |

Priority decays by 1 for every 20 newer tool/context records. Under budget pressure, lower-priority and older pairs are shortened further before being dropped as complete pairs.

## Real-World Telemetry

Measured from an anonymized 38-hour, tool-heavy coding & reverse-engineering session (**4,023 messages**, **74 consecutive auto-compactions**, 272k-window model triggering around ~230k):

| Metric | Observed Result |
|---|---|
| Reliability | **74 / 74** succeeded, 100% 9/9 sections intact, 0 errors / retries / fallbacks |
| Post-compaction input | **71.1k–75.3k** tokens (median **74.1k**, ~27% of window), ~156k net headroom per cycle |
| Work per cycle | Median **21 assistant steps + 82 tool calls** (min 41, max 248) — zero short-cycling |
| Prompt cache hit rate | Median **95.7%** between compactions (range **87.6%–98.8%**) |
| Cross-compaction dialogue span (at #74) | **34 verbatim user turns + 145 assistant turns** spanning **15.2 hours / 71 compactions** (user prose = only **2.0%** of tail chars) |
| Active tool floor (at #74) | **17 important / 4 change / 7 exec** from the latest ~7 minutes; **0 / 74** compactions ever starved non-read tools to zero |
| Trade-off (summary latency) | Median **~70s** per compaction (38s–152s) on the configured summary model |

> **Language note**: The nine-section summary prompt in [`compaction-nine-section.ts`](compaction-nine-section.ts#L65-L107) defaults to Chinese narrative while keeping file paths, code, commands, identifiers, and error strings verbatim. You can edit the `Rules:` bullet in `PROMPT` to use English or any other language.

## Installation

```sh
git clone https://github.com/Lightningxxl/opencode-lossless-compaction.git
cd opencode-lossless-compaction
npm ci --ignore-scripts
mkdir -p ~/.config/opencode/plugins
ln -s "$PWD" ~/.config/opencode/plugins/opencode-lossless-compaction
```

Restart the OpenCode server to load the plugin.

## Development & Verification

Requires Bun and npm:

```sh
npm test
npm run typecheck
```

Runtime logs are written to `~/.local/share/opencode/compaction-nine-section.log`:

```sh
grep -F "session=${OPENCODE_SESSION_ID}" ~/.local/share/opencode/compaction-nine-section.log
```

## License

[MIT](LICENSE)

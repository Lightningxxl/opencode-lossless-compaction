import type { SessionRequest } from "@opencode/plugin/promise/session"
import { countTokens } from "gpt-tokenizer/encoding/o200k_base"

export type Limits = { context: number; input?: number; output: number }
type Catalog = readonly { providerID: string; id: string; limit: Limits }[]

// Cross-provider estimate, not the provider's invoice. Treat special-token
// strings in transcripts as ordinary text.
const options = { disallowedSpecial: new Set<string>() }
export const tokens = (text: string) => countTokens(text, options)

export function limits(catalog: Catalog, ref: { providerID: string; id: string }) {
  const limit = catalog.find(m => m.providerID === ref.providerID && m.id === ref.id)?.limit
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0
  if (!limit || !valid(limit.context) || !valid(limit.output) || (limit.input != null && !valid(limit.input))) return
  return limit
}

export function inputWindow(limit: Limits) {
  return Math.min(limit.context, limit.input ?? limit.context)
}

// Count the rendered wire content, not the stored metadata.
export function messageCost(messages: SessionRequest["messages"]) {
  let total = 0
  for (const m of messages) {
    const text = JSON.stringify({ role: m.role, content: m.content })
    total += (text.length > 100_000 ? Buffer.byteLength(text) : tokens(text)) + 6
  }
  return total
}

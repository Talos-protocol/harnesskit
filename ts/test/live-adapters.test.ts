import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CassetteAdapter } from "../src/adapters/cassette.ts";
import { adapterFor, credentialFor, hasCredential } from "../src/adapters/index.ts";
import type { Message, ModelAdapter, StepRequest, ToolCallPart, ToolSpec } from "../src/core/types.ts";

/**
 * Live smoke tests, one per provider. Skipped unless HARNESSKIT_LIVE=1 and the
 * provider's key is set. Each runs one tool round trip: the model must call `add`,
 * get the result back (with its opaque reasoning echoed) and answer with the sum.
 *
 *   HARNESSKIT_LIVE=1 OPENAI_API_KEY=… node --test test/live-adapters.test.ts
 *
 * Model overrides: HARNESSKIT_LIVE_OPENAI_MODEL, HARNESSKIT_LIVE_GEMINI_MODEL,
 * HARNESSKIT_LIVE_COMPAT_MODEL (an openai-compatible:<profile>/<model> ref; that
 * test is skipped when it is unset). HARNESSKIT_LIVE_RECORD=<dir> also records each
 * exchange to <dir>/<provider>.jsonl for offline replay.
 */
const LIVE = process.env["HARNESSKIT_LIVE"] === "1";

const ADD: ToolSpec = {
  name: "add",
  description: "Add two integers and return the sum.",
  input_schema: { type: "object", additionalProperties: false, properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] },
  annotations: { read_only: true, destructive: false, idempotent: true, open_world: false },
  permission: "read",
};

async function skipReason(ref: string | undefined): Promise<string | false> {
  if (!LIVE) return "set HARNESSKIT_LIVE=1 to run live provider smoke tests";
  if (!ref) return "no model ref configured";
  const cred = await credentialFor(ref);
  return hasCredential(cred) ? false : `${cred.envVars.join(" or ")} not set`;
}

async function toolRoundTrip(ref: string): Promise<void> {
  let adapter: ModelAdapter = await adapterFor(ref);
  if (process.env["HARNESSKIT_LIVE_RECORD"]) {
    adapter = new CassetteAdapter(adapter, join(resolve(process.env["HARNESSKIT_LIVE_RECORD"]), `${ref.replace(/[^\w.-]+/g, "_")}.jsonl`), "record");
  }
  const messages: Message[] = [{ role: "user", parts: [{ type: "text", text: "Use the add tool to compute 2 + 3, then reply with just the number." }] }];
  const req = (): StepRequest => ({ model: ref, system: "You are a careful assistant. Always use tools for arithmetic.", messages: structuredClone(messages), tools: [ADD], tool_choice: "auto", reasoning: { effort: "low" }, max_output_tokens: 2000 });

  const first = await adapter.step(req());
  assert.equal(first.stop, "tool_use", `expected a tool call, got ${first.stop}: ${JSON.stringify(first.message.parts).slice(0, 400)}`);
  const calls = first.message.parts.filter((p): p is ToolCallPart => p.type === "tool_call");
  assert.ok(calls.length >= 1);
  assert.ok(first.usage.input_tokens + (first.usage.cache_read_tokens ?? 0) > 0, "usage reported");
  const opaque = first.message.parts.filter((p) => p.type === "opaque" || ("opaque" in p && p.opaque)).length;
  console.log(`# ${ref}: ${calls.length} call(s), ${opaque} part(s) with opaque data, usage ${JSON.stringify(first.usage)}`);

  messages.push(first.message, {
    role: "tool",
    parts: calls.map((c) => {
      const i = c.input as { a?: number; b?: number };
      return { type: "tool_result" as const, call_id: c.id, content: [{ type: "text" as const, text: String((i.a ?? 0) + (i.b ?? 0)) }], is_error: false };
    }),
  });
  const second = await adapter.step(req());
  assert.equal(second.stop, "end_turn");
  const text = second.message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
  assert.match(text, /5/);
}

const OPENAI = `openai:${process.env["HARNESSKIT_LIVE_OPENAI_MODEL"] ?? "gpt-6.2-sol"}`;
const GEMINI = `gemini:${process.env["HARNESSKIT_LIVE_GEMINI_MODEL"] ?? "gemini-4-hydrogen"}`;
const COMPAT = process.env["HARNESSKIT_LIVE_COMPAT_MODEL"];

test(`live: OpenAI Responses tool round trip (${OPENAI})`, { skip: await skipReason(OPENAI), timeout: 180_000 }, () => toolRoundTrip(OPENAI));
test(`live: Gemini tool round trip with thought signatures (${GEMINI})`, { skip: await skipReason(GEMINI), timeout: 180_000 }, () => toolRoundTrip(GEMINI));
test(`live: OpenAI-compatible tool round trip (${COMPAT ?? "HARNESSKIT_LIVE_COMPAT_MODEL unset"})`, { skip: await skipReason(COMPAT), timeout: 180_000 }, () => toolRoundTrip(COMPAT!));

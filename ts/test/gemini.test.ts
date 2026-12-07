import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import { CassetteAdapter } from "../src/adapters/cassette.ts";
import { GeminiAdapter, toGeminiRequest } from "../src/adapters/gemini.ts";
import type { Message, StepRequest, ToolSpec } from "../src/core/types.ts";

const MODEL = "gemini-4-hydrogen";
const TOOL: ToolSpec = {
  name: "get_temp",
  description: "Temperature for a city",
  input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  annotations: { read_only: true, destructive: false, idempotent: true, open_world: true },
  permission: "read",
};

function req(messages: Message[], extra: Partial<StepRequest> = {}): StepRequest {
  return { model: `gemini:${MODEL}`, system: "sys", messages, tools: [TOOL], tool_choice: "auto", max_output_tokens: 2048, ...extra };
}

/** A transport stand-in: records requests, replies with queued plain responses. */
function fakeClient(replies: unknown[]) {
  const calls: GenerateContentParameters[] = [];
  const client = {
    models: {
      async generateContent(p: GenerateContentParameters): Promise<GenerateContentResponse> {
        calls.push(structuredClone(p));
        const next = replies.shift();
        if (next === undefined) throw new Error("no reply queued");
        return next as GenerateContentResponse;
      },
    },
  };
  return { adapter: new GeminiAdapter({ client }), calls };
}

const USAGE = { promptTokenCount: 500, cachedContentTokenCount: 200, candidatesTokenCount: 40, thoughtsTokenCount: 60, totalTokenCount: 600 };
// Parallel calls: only the first functionCall of the step carries the signature (and the API gave no ids).
const FC_PARIS = { functionCall: { name: "get_temp", args: { city: "Paris" } }, thoughtSignature: "SIG_A" };
const FC_LONDON = { functionCall: { name: "get_temp", args: { city: "London" } } };

test("gemini: request maps system, tools, effort and token limit", () => {
  const p = toGeminiRequest(req([{ role: "user", parts: [{ type: "text", text: "hi" }] }], { reasoning: { effort: "xhigh" } }), MODEL);
  assert.equal(p.model, MODEL);
  assert.deepEqual(p.contents, [{ role: "user", parts: [{ text: "hi" }] }]);
  const c = p.config as Record<string, unknown>;
  assert.equal(c["systemInstruction"], "sys");
  assert.equal(c["maxOutputTokens"], 2048);
  assert.deepEqual(c["thinkingConfig"], { thinkingLevel: "XHIGH" });
  assert.deepEqual(c["tools"], [{ functionDeclarations: [{ name: "get_temp", description: "Temperature for a city", parametersJsonSchema: TOOL.input_schema }] }]);
  assert.deepEqual(c["toolConfig"], { functionCallingConfig: { mode: "AUTO" } });
  const none = toGeminiRequest(req([], { tool_choice: "none" }), MODEL).config as Record<string, unknown>;
  assert.deepEqual(none["toolConfig"], { functionCallingConfig: { mode: "NONE" } });
});

test("gemini: effort max is rejected as unsupported, not downgraded", () => {
  assert.throws(() => toGeminiRequest(req([], { reasoning: { effort: "max" } }), MODEL), (e: Error & { code?: string }) => e.code === "unsupported_capability");
});

test("gemini: parallel calls with a signature on the first; round-trip keeps it on that part, results after all calls", async () => {
  const { adapter, calls } = fakeClient([
    { candidates: [{ content: { role: "model", parts: [FC_PARIS, FC_LONDON] }, finishReason: "STOP" }], usageMetadata: USAGE },
    { candidates: [{ content: { role: "model", parts: [{ text: "Paris 18, London 12.", thoughtSignature: "SIG_B" }] }, finishReason: "STOP" }], usageMetadata: USAGE },
  ]);
  const history: Message[] = [{ role: "user", parts: [{ type: "text", text: "Paris and London?" }] }];
  const r1 = await adapter.step(req(history));
  assert.equal(r1.stop, "tool_use");
  assert.deepEqual(r1.usage, { input_tokens: 300, output_tokens: 100, cache_read_tokens: 200, cache_write_tokens: 0, reasoning_tokens: 60 });
  const [a, b] = r1.message.parts as { type: string; id: string; name: string; input: unknown; opaque?: { payload: unknown } }[];
  assert.equal(a!.type, "tool_call");
  assert.deepEqual(a!.input, { city: "Paris" });
  assert.deepEqual(a!.opaque, { provider: "gemini", model: MODEL, payload: FC_PARIS });
  assert.match(a!.id, /^hkg_[0-9a-f]{16}$/);
  assert.notEqual(a!.id, b!.id, "synthetic ids are unique within a step");
  // Same request → same ids (journal and cassette replays stay stable).
  const again = fakeClient([{ candidates: [{ content: { role: "model", parts: [FC_PARIS, FC_LONDON] }, finishReason: "STOP" }] }]);
  assert.equal(((await again.adapter.step(req(history))).message.parts[0] as { id: string }).id, a!.id);

  history.push(r1.message, {
    role: "tool",
    parts: [
      { type: "tool_result", call_id: a!.id, content: [{ type: "text", text: "18" }], is_error: false },
      { type: "tool_result", call_id: b!.id, content: [{ type: "text", text: "no data" }], is_error: true },
    ],
  });
  const r2 = await adapter.step(req(history));
  assert.deepEqual(calls[1]!.contents, [
    { role: "user", parts: [{ text: "Paris and London?" }] },
    { role: "model", parts: [FC_PARIS, FC_LONDON] },
    {
      role: "user",
      parts: [
        { functionResponse: { name: "get_temp", response: { output: "18" } } },
        { functionResponse: { name: "get_temp", response: { error: "no data" } } },
      ],
    },
  ]);
  assert.equal(r2.stop, "end_turn");
  assert.deepEqual(r2.message.parts, [{ type: "text", text: "Paris 18, London 12.", opaque: { provider: "gemini", model: MODEL, payload: { text: "Paris 18, London 12.", thoughtSignature: "SIG_B" } } }]);
});

test("gemini: signatures never reach another model; API-issued call ids are kept", () => {
  const history: Message[] = [
    { role: "user", parts: [{ type: "text", text: "q" }] },
    {
      role: "assistant",
      parts: [
        { type: "text", text: "checking", opaque: { provider: "gemini", model: MODEL, payload: { text: "checking", thoughtSignature: "S1" } } },
        { type: "tool_call", id: "fc-9", name: "get_temp", input: { city: "Oslo" }, opaque: { provider: "gemini", model: MODEL, payload: { functionCall: { id: "fc-9", name: "get_temp", args: { city: "Oslo" } }, thoughtSignature: "S2" } } },
      ],
    },
    { role: "tool", parts: [{ type: "tool_result", call_id: "fc-9", content: [{ type: "text", text: "3" }], is_error: false }] },
  ];
  const other = toGeminiRequest({ ...req(history), model: "gemini:gemini-4-carbon" }, "gemini-4-carbon");
  assert.deepEqual(other.contents, [
    { role: "user", parts: [{ text: "q" }] },
    { role: "model", parts: [{ text: "checking" }, { functionCall: { id: "fc-9", name: "get_temp", args: { city: "Oslo" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "fc-9", name: "get_temp", response: { output: "3" } } }] },
  ]);
  assert.ok(!JSON.stringify(other.contents).includes("thoughtSignature"));
});

test("gemini: safety finishes and prompt blocks are refusals; MAX_TOKENS is max_tokens", async () => {
  const { adapter } = fakeClient([
    { candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY", finishMessage: "blocked" }], usageMetadata: USAGE },
    { promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "nope" }, usageMetadata: { promptTokenCount: 10 } },
    { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "MAX_TOKENS" }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "RECITATION" }] },
  ]);
  const m: Message[] = [{ role: "user", parts: [{ type: "text", text: "x" }] }];
  const s = await adapter.step(req(m));
  assert.deepEqual([s.stop, s.refusal, s.message.parts], ["refusal", { category: "safety", explanation: "blocked" }, []]);
  const p = await adapter.step(req(m));
  assert.deepEqual([p.stop, p.refusal], ["refusal", { category: "prohibited_content", explanation: "nope" }]);
  assert.equal((await adapter.step(req(m))).stop, "max_tokens");
  assert.equal((await adapter.step(req(m))).refusal?.category, "recitation");
});

test("gemini: cassette record then replay preserves signatures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-gemini-"));
  try {
    const path = join(dir, "c.jsonl");
    const { adapter } = fakeClient([{ candidates: [{ content: { role: "model", parts: [FC_PARIS] }, finishReason: "STOP" }], usageMetadata: USAGE }]);
    const r = req([{ role: "user", parts: [{ type: "text", text: "Paris?" }] }]);
    const recorded = await new CassetteAdapter(adapter, path, "record").step(structuredClone(r));
    const replayed = await new CassetteAdapter(null, path, "replay").step(structuredClone(r));
    assert.deepEqual(replayed, recorded);
    assert.equal((replayed.message.parts[0] as { opaque: { payload: { thoughtSignature: string } } }).opaque.payload.thoughtSignature, "SIG_A");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

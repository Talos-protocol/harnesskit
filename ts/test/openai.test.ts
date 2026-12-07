import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CassetteAdapter } from "../src/adapters/cassette.ts";
import { OpenAIAdapter, isStrictSchema, toOpenAIRequest } from "../src/adapters/openai.ts";
import type { Message, StepRequest, ToolSpec } from "../src/core/types.ts";

const MODEL = "gpt-6.2-sol";
const ANN = { read_only: true, destructive: false, idempotent: true, open_world: false };
const ADD: ToolSpec = {
  name: "add",
  description: "Add two numbers",
  input_schema: { type: "object", additionalProperties: false, properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
  annotations: ANN,
  permission: "read",
};
const LOOSE: ToolSpec = { ...ADD, name: "search", input_schema: { type: "object", properties: { q: { type: "string" }, limit: { type: "number" } }, required: ["q"] } };

function req(messages: Message[], extra: Partial<StepRequest> = {}): StepRequest {
  return { model: `openai:${MODEL}`, system: "be brief", messages, tools: [ADD, LOOSE], tool_choice: "auto", max_output_tokens: 1000, ...extra };
}

const REASONING = { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "gAAAA-enc" };
const CALL_A = { id: "fc_1", type: "function_call", call_id: "call_a", name: "add", arguments: '{"a":1,"b":2}', status: "completed" };
const CALL_B = { id: "fc_2", type: "function_call", call_id: "call_b", name: "add", arguments: '{ "a": 3, "b": 4 }', status: "completed" };
const MSG = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Adding both.", annotations: [] }] };

function response(output: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1,
    model: `${MODEL}-2026-11-01`,
    status: "completed",
    output,
    usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 }, output_tokens: 250, output_tokens_details: { reasoning_tokens: 200 }, total_tokens: 1250 },
    ...extra,
  };
}

/** The real SDK over a mocked fetch: records request bodies, replies with queued JSON. */
function mockOpenAI(replies: unknown[]) {
  const bodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    bodies.push(JSON.parse(String(init?.body)));
    const next = replies.shift();
    if (next === undefined) throw new Error("no reply queued");
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { adapter: new OpenAIAdapter({ apiKey: "test-key", fetch }), bodies, urls };
}

test("openai: request is stateless with encrypted reasoning, tools, strictness and effort", () => {
  const params = toOpenAIRequest(req([{ role: "user", parts: [{ type: "text", text: "1+2?" }] }], { reasoning: { effort: "xhigh" } }), MODEL) as unknown as Record<string, unknown>;
  assert.equal(params["model"], MODEL);
  assert.equal(params["store"], false);
  assert.deepEqual(params["include"], ["reasoning.encrypted_content"]);
  assert.equal(params["instructions"], "be brief");
  assert.equal(params["max_output_tokens"], 1000);
  assert.equal(params["previous_response_id"], undefined);
  assert.deepEqual(params["reasoning"], { effort: "xhigh" });
  assert.equal(params["tool_choice"], "auto");
  const tools = params["tools"] as { name: string; strict: boolean; type: string }[];
  assert.deepEqual(tools.map((t) => [t.type, t.name, t.strict]), [["function", "add", true], ["function", "search", false]]);
  assert.deepEqual(params["input"], [{ role: "user", content: [{ type: "input_text", text: "1+2?" }] }]);
  assert.equal(isStrictSchema({ type: "object", additionalProperties: false, properties: { x: { type: "object", properties: {} } }, required: ["x"] }), false, "nested objects must be closed too");
});

test("openai: provider_options pass through but cannot override owned fields", () => {
  const params = toOpenAIRequest(req([], { provider_options: { openai: { service_tier: "flex", store: true, previous_response_id: "resp_x" } } }), MODEL) as unknown as Record<string, unknown>;
  assert.equal(params["service_tier"], "flex");
  assert.equal(params["store"], false);
  assert.equal(params["previous_response_id"], undefined);
});

test("openai: response maps parallel calls, reasoning, sidecars and usage; round-trips byte-identical", async () => {
  const { adapter, bodies, urls } = mockOpenAI([response([REASONING, MSG, CALL_A, CALL_B]), response([{ ...MSG, id: "msg_2", content: [{ type: "output_text", text: "3 and 7", annotations: [] }] }])]);
  const history: Message[] = [{ role: "user", parts: [{ type: "text", text: "1+2 and 3+4?" }] }];
  const r1 = await adapter.step(req(history));
  assert.match(urls[0]!, /\/responses$/);
  assert.equal(r1.stop, "tool_use");
  assert.equal(r1.model, `openai:${MODEL}`, "tagged with the requested id, so the echo check matches next step");
  assert.deepEqual(r1.usage, { input_tokens: 300, output_tokens: 250, cache_read_tokens: 600, cache_write_tokens: 100, reasoning_tokens: 200 });
  const [rs, txt, a, b] = r1.message.parts;
  assert.deepEqual(rs, { type: "opaque", provider: "openai", model: MODEL, payload: REASONING });
  assert.deepEqual(txt, { type: "text", text: "Adding both.", opaque: { provider: "openai", model: MODEL, payload: MSG } });
  assert.deepEqual(a, { type: "tool_call", id: "call_a", name: "add", input: { a: 1, b: 2 }, opaque: { provider: "openai", model: MODEL, payload: CALL_A } });
  assert.equal((b as { input: unknown }).input && JSON.stringify((b as { input: unknown }).input), '{"a":3,"b":4}');

  history.push(r1.message, {
    role: "tool",
    parts: [
      { type: "tool_result", call_id: "call_a", content: [{ type: "text", text: "3" }], is_error: false },
      { type: "tool_result", call_id: "call_b", content: [{ type: "text", text: "7" }], is_error: false },
    ],
  });
  const r2 = await adapter.step(req(history));
  assert.equal(r2.stop, "end_turn");
  // Every output item goes back exactly as received (raw argument strings included), then the outputs in call order.
  assert.deepEqual(bodies[1]!["input"], [
    { role: "user", content: [{ type: "input_text", text: "1+2 and 3+4?" }] },
    REASONING,
    MSG,
    CALL_A,
    CALL_B,
    { type: "function_call_output", call_id: "call_a", output: "3" },
    { type: "function_call_output", call_id: "call_b", output: "7" },
  ]);
});

test("openai: opaque reasoning and sidecars are dropped for another model or provider", () => {
  const history: Message[] = [
    { role: "user", parts: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      parts: [
        { type: "opaque", provider: "openai", model: MODEL, payload: REASONING },
        { type: "opaque", provider: "anthropic", model: MODEL, payload: { type: "thinking" } },
        { type: "text", text: "Adding both.", opaque: { provider: "openai", model: MODEL, payload: MSG } },
        { type: "tool_call", id: "call_a", name: "add", input: { a: 1, b: 2 }, opaque: { provider: "openai", model: MODEL, payload: CALL_A } },
      ],
    },
  ];
  const other = toOpenAIRequest({ ...req(history), model: "openai:gpt-6-luna" }, "gpt-6-luna") as unknown as { input: unknown[] };
  assert.deepEqual(other.input.slice(1), [
    { role: "assistant", content: "Adding both." },
    { type: "function_call", call_id: "call_a", name: "add", arguments: '{"a":1,"b":2}' },
  ]);
  const azure = toOpenAIRequest(req(history), MODEL, "azure-openai") as unknown as { input: unknown[] };
  assert.equal(azure.input.length, 3, "same model name on another endpoint gets nothing opaque");
  const same = toOpenAIRequest(req(history), MODEL) as unknown as { input: unknown[] };
  assert.deepEqual(same.input.slice(1), [REASONING, MSG, CALL_A], "the anthropic block is never sent to openai");
});

test("openai: refusals, content filters, truncation and malformed arguments", async () => {
  const { adapter } = mockOpenAI([
    response([{ ...MSG, content: [{ type: "refusal", refusal: "I can't help with that." }] }]),
    response([], { status: "incomplete", incomplete_details: { reason: "content_filter" } }),
    response([{ ...MSG, content: [{ type: "output_text", text: "partial", annotations: [] }] }], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }),
    response([{ ...CALL_A, arguments: '{"a":1,' }, { ...CALL_B, status: "incomplete", arguments: '{"a"' }]),
  ]);
  const msgs: Message[] = [{ role: "user", parts: [{ type: "text", text: "x" }] }];
  const refused = await adapter.step(req(msgs));
  assert.equal(refused.stop, "refusal");
  assert.deepEqual(refused.refusal, { category: null, explanation: "I can't help with that." });
  assert.deepEqual(refused.message.parts, []);
  const filtered = await adapter.step(req(msgs));
  assert.equal(filtered.stop, "refusal");
  assert.equal(filtered.refusal?.category, "content_filter");
  const cut = await adapter.step(req(msgs));
  assert.equal(cut.stop, "max_tokens");
  const bad = await adapter.step(req(msgs));
  assert.equal(bad.message.parts.length, 1, "an incomplete call is never executed");
  assert.equal((bad.message.parts[0] as { input: unknown }).input, '{"a":1,', "malformed JSON stays a raw string; the runtime turns it into an is_error result");
});

test("openai: a failed response throws", async () => {
  const { adapter } = mockOpenAI([response([], { status: "failed", error: { code: "server_error", message: "boom" } })]);
  await assert.rejects(adapter.step(req([{ role: "user", parts: [{ type: "text", text: "x" }] }])), /server_error: boom/);
});

test("openai: cassette record then offline replay returns identical results, opaque data included", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-openai-"));
  try {
    const path = join(dir, "c.jsonl");
    const { adapter } = mockOpenAI([response([REASONING, CALL_A])]);
    const r = req([{ role: "user", parts: [{ type: "text", text: "1+2?" }] }]);
    const recorded = await new CassetteAdapter(adapter, path, "record").step(structuredClone(r));
    assert.ok(readFileSync(path, "utf8").includes("gAAAA-enc"), "encrypted reasoning is recorded (it is normalized data, not a secret)");
    assert.ok(!readFileSync(path, "utf8").includes("test-key"), "the API key never is");
    const replayed = await new CassetteAdapter(null, path, "replay").step(structuredClone(r));
    assert.deepEqual(replayed, recorded);
    assert.deepEqual(replayed.message.parts[1], { type: "tool_call", id: "call_a", name: "add", input: { a: 1, b: 2 }, opaque: { provider: "openai", model: MODEL, payload: CALL_A } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

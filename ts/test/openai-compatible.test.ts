import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CassetteAdapter } from "../src/adapters/cassette.ts";
import { OpenAICompatibleAdapter, parseCompatRef, resolveProfile, type CompatProfile } from "../src/adapters/openai-compatible.ts";
import type { Message, StepRequest, ToolSpec } from "../src/core/types.ts";

const TOOL: ToolSpec = {
  name: "read",
  description: "Read a file",
  input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  annotations: { read_only: true, destructive: false, idempotent: true, open_world: false },
  permission: "read",
};

function req(model: string, messages: Message[], extra: Partial<StepRequest> = {}): StepRequest {
  return { model, system: "sys", messages, tools: [TOOL], tool_choice: "auto", max_output_tokens: 512, ...extra };
}

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function mockFetch(replies: (unknown | { sse: string[] })[]) {
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    const next = replies.shift();
    if (next === undefined) throw new Error("no reply queued");
    if (typeof next === "object" && next !== null && "sse" in next) {
      const text = (next as { sse: string[] }).sse.map((d) => `data: ${d}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (typeof next === "object" && next !== null && "status" in next) {
      const n = next as { status: number; text: string };
      return new Response(n.text, { status: n.status });
    }
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

function adapter(profile: string, replies: unknown[], over: Record<string, Partial<CompatProfile>> = {}, apiKey?: string) {
  const m = mockFetch(replies);
  return { a: new OpenAICompatibleAdapter({ profile, config: resolveProfile(profile, over), fetch: m.fetch, ...(apiKey ? { apiKey } : {}) }), sent: m.sent };
}

const completion = (message: Record<string, unknown>, finish = "stop", usage: Record<string, unknown> = { prompt_tokens: 100, completion_tokens: 20 }) => ({
  choices: [{ message: { role: "assistant", content: null, ...message }, finish_reason: finish }],
  usage,
});

test("compat: model refs carry a profile and a model id that may contain / and :", () => {
  assert.deepEqual(parseCompatRef("openai-compatible:ollama/llama3.1:8b"), { profile: "ollama", model: "llama3.1:8b" });
  assert.deepEqual(parseCompatRef("openai-compatible:openrouter/openai/gpt-6.2-sol"), { profile: "openrouter", model: "openai/gpt-6.2-sol" });
  assert.deepEqual(parseCompatRef("oai-compat:vllm/m"), { profile: "vllm", model: "m" });
  assert.throws(() => parseCompatRef("openai-compatible:ollama"), /profile>\/<model/);
  assert.throws(() => resolveProfile("nope"), /unknown OpenAI-compatible profile "nope"/);
  assert.throws(() => resolveProfile("mine", { mine: { tools: true } }), /needs a baseURL/);
  const custom = resolveProfile("mine", { mine: { baseURL: "http://box:9000/v1", apiKeyEnv: "BOX_KEY" } });
  assert.equal(custom.parallelToolCalls, false, "new endpoints start conservative");
});

test("compat: request maps system, tools, tool results and the parallel flag; no key sent to a keyless local endpoint", async () => {
  const { a, sent } = adapter("ollama", [completion({ content: "done" })]);
  const history: Message[] = [
    { role: "user", parts: [{ type: "text", text: "read a" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "read", input: { path: "a" } }] },
    { role: "tool", parts: [{ type: "tool_result", call_id: "c1", content: [{ type: "text", text: "A" }], is_error: false }] },
  ];
  const r = await a.step(req("openai-compatible:ollama/llama3.1:8b", history));
  assert.equal(sent[0]!.url, "http://localhost:11434/v1/chat/completions");
  assert.equal(sent[0]!.headers["authorization"], undefined);
  const body = sent[0]!.body;
  assert.equal(body["model"], "llama3.1:8b");
  assert.equal(body["max_tokens"], 512);
  assert.equal(body["parallel_tool_calls"], false);
  assert.deepEqual(body["messages"], [
    { role: "system", content: "sys" },
    { role: "user", content: "read a" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "A" },
  ]);
  assert.deepEqual(body["tools"], [{ type: "function", function: { name: "read", description: "Read a file", parameters: TOOL.input_schema } }]);
  assert.equal(r.model, "openai-compatible:ollama/llama3.1:8b");
  assert.deepEqual(r.usage, { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 });
});

test("compat: a model without tool calling fails before any request", async () => {
  const { a, sent } = adapter("ollama", [], { ollama: { models: { "gemma3:4b": { tools: false } } } });
  await assert.rejects(a.step(req("openai-compatible:ollama/gemma3:4b", [{ role: "user", parts: [{ type: "text", text: "x" }] }])), /has no tool calling/);
  assert.equal(sent.length, 0);
  // The same model without tools is fine.
  const ok = adapter("ollama", [completion({ content: "hi" })], { ollama: { models: { "gemma3:4b": { tools: false } } } });
  assert.equal((await ok.a.step(req("openai-compatible:ollama/gemma3:4b", [{ role: "user", parts: [{ type: "text", text: "x" }] }], { tools: [] }))).stop, "end_turn");
});

test("compat: a keyed profile needs its env var, and sends it as a bearer token", async () => {
  const saved = process.env["DEEPSEEK_API_KEY"];
  delete process.env["DEEPSEEK_API_KEY"];
  try {
    assert.throws(() => new OpenAICompatibleAdapter({ profile: "deepseek", config: resolveProfile("deepseek") }), /DEEPSEEK_API_KEY is not set/);
  } finally {
    if (saved !== undefined) process.env["DEEPSEEK_API_KEY"] = saved;
  }
  const { a, sent } = adapter("deepseek", [completion({ content: "ok" })], {}, "sk-test");
  await a.step(req("openai-compatible:deepseek/deepseek-v4-pro", [{ role: "user", parts: [{ type: "text", text: "x" }] }]));
  assert.equal(sent[0]!.headers["authorization"], "Bearer sk-test");
  assert.equal(sent[0]!.url, "https://api.deepseek.com/chat/completions");
});

test("compat: DeepSeek reasoning_content rides as a sidecar and is echoed inside the tool loop, same model only", async () => {
  const { a, sent } = adapter(
    "deepseek",
    [
      completion({ reasoning_content: "think A", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path": "a"}' } }, { id: "c2", type: "function", function: { name: "read", arguments: '{"path":"b"}' } }] }, "tool_calls"),
      completion({ content: "AB", reasoning_content: "think B" }),
    ],
    {},
    "sk",
  );
  const ref = "openai-compatible:deepseek/deepseek-v4-pro";
  const history: Message[] = [{ role: "user", parts: [{ type: "text", text: "read a and b" }] }];
  const r1 = await a.step(req(ref, history));
  assert.equal(r1.stop, "tool_use");
  assert.equal(r1.message.parts.length, 2, "parallel calls kept");
  assert.deepEqual((r1.message.parts[0] as { opaque: unknown }).opaque, { provider: "openai-compatible:deepseek", model: "deepseek-v4-pro", payload: { arguments: '{"path": "a"}', reasoning_content: "think A" } });
  history.push(r1.message, {
    role: "tool",
    parts: [
      { type: "tool_result", call_id: "c1", content: [{ type: "text", text: "A" }], is_error: false },
      { type: "tool_result", call_id: "c2", content: [{ type: "text", text: "B" }], is_error: false },
    ],
  });
  const r2 = await a.step(req(ref, history));
  const assistant = (sent[1]!.body["messages"] as Record<string, unknown>[])[2]!;
  assert.deepEqual(assistant, {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "c1", type: "function", function: { name: "read", arguments: '{"path": "a"}' } },
      { id: "c2", type: "function", function: { name: "read", arguments: '{"path":"b"}' } },
    ],
    reasoning_content: "think A",
  });
  assert.deepEqual(r2.message.parts, [{ type: "text", text: "AB", opaque: { provider: "openai-compatible:deepseek", model: "deepseek-v4-pro", payload: { reasoning_content: "think B" } } }]);

  // Another model on the same endpoint gets neither the reasoning nor the original argument strings.
  const other = adapter("deepseek", [completion({ content: "x" })], {}, "sk");
  await other.a.step(req("openai-compatible:deepseek/deepseek-flash", history));
  const echoed = (other.sent[0]!.body["messages"] as Record<string, unknown>[])[2]!;
  assert.equal(echoed["reasoning_content"], undefined);
  assert.equal((echoed["tool_calls"] as { function: { arguments: string } }[])[0]!.function.arguments, '{"path":"a"}');
});

test("compat: profiles that do not echo reasoning still capture it", async () => {
  const { a, sent } = adapter("vllm", [completion({ content: "hi", reasoning_content: "r" }), completion({ content: "again" })]);
  const ref = "openai-compatible:vllm/qwen3";
  const history: Message[] = [{ role: "user", parts: [{ type: "text", text: "x" }] }];
  const r = await a.step(req(ref, history));
  assert.deepEqual((r.message.parts[0] as { opaque: unknown }).opaque, { provider: "openai-compatible:vllm", model: "qwen3", payload: { reasoning_content: "r" } });
  history.push(r.message, { role: "user", parts: [{ type: "text", text: "y" }] });
  await a.step(req(ref, history));
  assert.equal((sent[1]!.body["messages"] as Record<string, unknown>[])[2]!["reasoning_content"], undefined);
});

test("compat: streaming accumulates text, tool-call deltas and the final usage chunk", async () => {
  const { a, sent } = adapter(
    "ollama",
    [
      {
        sse: [
          JSON.stringify({ choices: [{ delta: { role: "assistant", content: "Let me " } }] }),
          JSON.stringify({ choices: [{ delta: { content: "look." } }] }),
          JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: '{"pa' } }] } }] }),
          JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 9 } }),
        ],
      },
    ],
    { ollama: { stream: true } },
  );
  const r = await a.step(req("openai-compatible:ollama/qwen3:8b", [{ role: "user", parts: [{ type: "text", text: "x" }] }]));
  assert.equal(sent[0]!.body["stream"], true);
  assert.deepEqual(sent[0]!.body["stream_options"], { include_usage: true });
  assert.equal(r.stop, "tool_use");
  assert.equal((r.message.parts[0] as { text: string }).text, "Let me look.");
  assert.deepEqual((r.message.parts[1] as { input: unknown }).input, { path: "a" });
  assert.deepEqual(r.usage, { input_tokens: 50, output_tokens: 9, cache_read_tokens: 0 });
});

test("compat: no streaming where streams carry no usage, even when asked", async () => {
  const { a, sent } = adapter("vllm", [completion({ content: "x" })], { vllm: { stream: true } });
  await a.step(req("openai-compatible:vllm/m", [{ role: "user", parts: [{ type: "text", text: "x" }] }]));
  assert.equal(sent[0]!.body["stream"], undefined);
});

test("compat: refusals, length, effort levels and HTTP errors", async () => {
  const { a } = adapter(
    "groq",
    [completion({ content: "" }, "content_filter"), completion({ refusal: "no" }), completion({ content: "cut" }, "length"), { status: 400, text: '{"error":"model does not support tools"}' }],
    { groq: { effortLevels: ["low", "medium", "high"] } },
    "gsk",
  );
  const ref = "openai-compatible:groq/m";
  const m: Message[] = [{ role: "user", parts: [{ type: "text", text: "x" }] }];
  assert.deepEqual((await a.step(req(ref, m))).refusal, { category: "content_filter", explanation: null });
  assert.deepEqual((await a.step(req(ref, m))).refusal, { category: null, explanation: "no" });
  assert.equal((await a.step(req(ref, m))).stop, "max_tokens");
  await assert.rejects(a.step(req(ref, m, { reasoning: { effort: "max" } })), /does not accept reasoning effort "max"/);
  await assert.rejects(a.step(req(ref, m)), /HTTP 400.*may not support tool calling/);
});

test("compat: cassette record then replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-compat-"));
  try {
    const path = join(dir, "c.jsonl");
    const { a } = adapter("openrouter", [completion({ content: "hi", reasoning_details: [{ type: "reasoning.encrypted", data: "xyz" }] })], {}, "or-key");
    const r = req("openai-compatible:openrouter/openai/gpt-6.2-sol", [{ role: "user", parts: [{ type: "text", text: "x" }] }]);
    const recorded = await new CassetteAdapter(a, path, "record").step(structuredClone(r));
    const replayed = await new CassetteAdapter(null, path, "replay").step(structuredClone(r));
    assert.deepEqual(replayed, recorded);
    assert.deepEqual((replayed.message.parts[0] as { opaque: { payload: unknown } }).opaque.payload, { reasoning_details: [{ type: "reasoning.encrypted", data: "xyz" }] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kaggle profile: the Kaggle model proxy, its URL and key from MODEL_PROXY_URL / MODEL_PROXY_API_KEY (as `kaggle benchmarks auth` writes them)", async () => {
  const kaggle = resolveProfile("kaggle");
  assert.equal(kaggle.apiKeyEnv, "MODEL_PROXY_API_KEY");
  assert.equal(kaggle.baseURLEnv, "MODEL_PROXY_URL");
  assert.equal(kaggle.tools, true);
  const ref = parseCompatRef("openai-compatible:kaggle/anthropic/claude-sonnet-5-5");
  assert.deepEqual(ref, { profile: "kaggle", model: "anthropic/claude-sonnet-5-5" });

  const reply = { id: "x", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
  for (const url of ["https://mp.kaggle.example/models", "https://mp.kaggle.example/models/openapi", "https://mp.kaggle.example/models/genai/"]) {
    const { fetch, sent } = mockFetch([reply]);
    const a = new OpenAICompatibleAdapter({ profile: "kaggle", config: kaggle, apiKey: "k", fetch, env: { MODEL_PROXY_URL: url } });
    const r = await a.step(req("openai-compatible:kaggle/anthropic/claude-sonnet-5-5", [{ role: "user", parts: [{ type: "text", text: "hi" }] }], { tools: [] }));
    assert.equal(sent[0]!.url, "https://mp.kaggle.example/models/openapi/chat/completions", url);
    assert.equal(sent[0]!.body["model"], "anthropic/claude-sonnet-5-5");
    assert.equal(sent[0]!.headers["authorization"], "Bearer k");
    assert.equal("temperature" in sent[0]!.body, false, "the proxy rejects temperature for some models");
    assert.equal(r.stop, "end_turn");
  }
  assert.throws(() => new OpenAICompatibleAdapter({ profile: "kaggle", config: kaggle, apiKey: "k", env: {} }), /MODEL_PROXY_URL is not set[\s\S]*kaggle benchmarks auth/);
});

test("kaggle profile: the proxy's own cost (nanodollars) becomes usage.cost_usd; a credentials file is re-read every step", async () => {
  const kaggle = resolveProfile("kaggle");
  const dir = mkdtempSync(join(tmpdir(), "hk-kaggle-"));
  const creds = join(dir, "proxy.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(creds, JSON.stringify({ baseUri: "https://one.example/models", token: "t1" }));
  const reply = (n: number) => ({ id: "x", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 454, completion_tokens: 66, cost: { input_tokens_cost_nanodollars: 908000 * n, output_tokens_cost_nanodollars: 660000 } } });
  const { fetch, sent } = mockFetch([reply(1), reply(2)]);
  const a = new OpenAICompatibleAdapter({ profile: "kaggle", config: kaggle, fetch, env: { MODEL_PROXY_CREDENTIALS_FILE: creds } });
  const m = "openai-compatible:kaggle/anthropic/claude-sonnet-5@default";
  const r1 = await a.step(req(m, [{ role: "user", parts: [{ type: "text", text: "hi" }] }], { tools: [] }));
  assert.equal(r1.usage.cost_usd, 0.001568);
  writeFileSync(creds, JSON.stringify({ baseUri: "https://two.example/models/openapi", token: "t2" }));
  await a.step(req(m, [{ role: "user", parts: [{ type: "text", text: "hi" }] }], { tools: [] }));
  assert.equal(sent[0]!.url, "https://one.example/models/openapi/chat/completions");
  assert.equal(sent[0]!.headers["authorization"], "Bearer t1");
  assert.equal(sent[1]!.url, "https://two.example/models/openapi/chat/completions");
  assert.equal(sent[1]!.headers["authorization"], "Bearer t2");
  rmSync(dir, { recursive: true, force: true });
});

test("kaggle profile: a credentials file alone satisfies the credential check", async () => {
  const { credentialFor, hasCredential } = await import("../src/adapters/index.ts");
  const c = await credentialFor("openai-compatible:kaggle/google/gemini-3-flash-preview");
  assert.equal(hasCredential(c, {}), false);
  assert.equal(hasCredential(c, { MODEL_PROXY_API_KEY: "k" }), true);
  assert.equal(hasCredential(c, { MODEL_PROXY_CREDENTIALS_FILE: "/tmp/x.json" }), true);
});

test("kaggle profile: reasoning effort is sent; if the endpoint rejects it (400) the call is retried once without it and it is not sent again", async () => {
  const kaggle = resolveProfile("kaggle");
  const ok = { id: "x", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
  const { fetch, sent } = mockFetch([{ status: 400, text: '{"message":"Unknown parameter: reasoning_effort"}' }, ok, ok]);
  const a = new OpenAICompatibleAdapter({ profile: "kaggle", config: kaggle, apiKey: "k", fetch, env: { MODEL_PROXY_URL: "https://mp.example/models" } });
  const m = "openai-compatible:kaggle/google/gemini-3-flash-preview";
  const q = () => req(m, [{ role: "user", parts: [{ type: "text", text: "hi" }] }], { tools: [], reasoning: { effort: "high" } });
  assert.equal((await a.step(q())).stop, "end_turn");
  await a.step(q());
  assert.equal(sent[0]!.body["reasoning_effort"], "high");
  assert.equal("reasoning_effort" in sent[1]!.body, false);
  assert.equal("reasoning_effort" in sent[2]!.body, false, "remembered for this adapter and model");
  // A scheduled effort (clamp) the endpoint does not list is lowered to the nearest it does, not an error.
  const { fetch: f2, sent: s2 } = mockFetch([ok]);
  const b = new OpenAICompatibleAdapter({ profile: "kaggle", config: kaggle, apiKey: "k", fetch: f2, env: { MODEL_PROXY_URL: "https://mp.example/models" } });
  await b.step(req(m, [{ role: "user", parts: [{ type: "text", text: "hi" }] }], { tools: [], reasoning: { effort: "max", clamp: true } }));
  assert.equal(s2[0]!.body["reasoning_effort"], "high");
});

test("tool-call JSON repair: fenced, trailing-comma, truncated-brace and doubled arguments are repaired; unrecoverable text stays an error for the model", async () => {
  const { repairToolArguments } = await import("../src/adapters/openai-compatible.ts");
  assert.deepEqual(repairToolArguments('```json\n{"path": "a.py"}\n```'), { path: "a.py" });
  assert.deepEqual(repairToolArguments('{"path": "a.py", "n": 2,}'), { path: "a.py", n: 2 });
  assert.deepEqual(repairToolArguments('{"path": "a.py", "opts": {"deep": [1, 2'), { path: "a.py", opts: { deep: [1, 2] } });
  assert.deepEqual(repairToolArguments('{"q": "x"}{"q": "x"}'), { q: "x" }, "a provider that concatenated the same call twice");
  assert.deepEqual(repairToolArguments('Sure! {"q": "say \\"hi\\""} hope that helps'), { q: 'say "hi"' });
  assert.equal(repairToolArguments("not json at all"), undefined);
  assert.equal(repairToolArguments('{"a": 1}{"b": 2}'), undefined, "two different objects are ambiguous: not guessed");
});

test("modal profile: an OpenAI-compatible server we run on Modal (vLLM); URL and key from MODAL_LLM_URL / MODAL_LLM_API_KEY", async () => {
  const modal = resolveProfile("modal");
  const ok = { id: "x", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
  const { fetch, sent } = mockFetch([ok]);
  const a = new OpenAICompatibleAdapter({ profile: "modal", config: modal, fetch, env: { MODAL_LLM_URL: "https://ws--llm-serve.modal.run/", MODAL_LLM_API_KEY: "k" } });
  await a.step(req("openai-compatible:modal/Qwen/Qwen3-Coder-30B-A3B-Instruct", [{ role: "user", parts: [{ type: "text", text: "hi" }] }], { reasoning: { effort: "high", clamp: true } }));
  assert.equal(sent[0]!.url, "https://ws--llm-serve.modal.run/v1/chat/completions");
  assert.equal(sent[0]!.body["model"], "Qwen/Qwen3-Coder-30B-A3B-Instruct");
  assert.equal(sent[0]!.headers["authorization"], "Bearer k");
  assert.equal(sent[0]!.body["parallel_tool_calls"], false);
  assert.equal("reasoning_effort" in sent[0]!.body, false, "not a reasoning model: a scheduled effort is dropped, not an error");
  assert.throws(() => new OpenAICompatibleAdapter({ profile: "modal", config: modal, env: {} }), /MODAL_LLM_URL is not set/);
});

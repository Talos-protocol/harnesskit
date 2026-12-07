import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicAdapter } from "../src/adapters/anthropic.ts";
import { GeminiAdapter } from "../src/adapters/gemini.ts";
import { MissingApiKeyError, ModelRouter, UnknownProviderError, adapterFor, adapterKey, credentialFor, hasCredential, parseModelRef } from "../src/adapters/index.ts";
import { OpenAICompatibleAdapter } from "../src/adapters/openai-compatible.ts";
import { OpenAIAdapter } from "../src/adapters/openai.ts";
import { DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { PendingToolCallsError, pendingToolCalls, runLoop } from "../src/runtime/loop.ts";
import { ScriptedAdapter } from "../src/adapters/scripted.ts";
import type { Message } from "../src/core/types.ts";

test("registry: model refs parse with aliases; ids may contain : and /", () => {
  assert.deepEqual(parseModelRef("anthropic:claude-opus-5-5"), { provider: "anthropic", model: "claude-opus-5-5" });
  assert.deepEqual(parseModelRef("google:gemini-4-neon"), { provider: "gemini", model: "gemini-4-neon" });
  assert.deepEqual(parseModelRef("openai-compatible:ollama/llama3.1:8b"), { provider: "openai-compatible", profile: "ollama", model: "llama3.1:8b" });
  assert.throws(() => parseModelRef("mistral:large"), UnknownProviderError);
  assert.throws(() => parseModelRef("openai"), /Invalid model ref/);
  assert.throws(() => parseModelRef("openai-compatible:ollama"), /<profile>\/<model>/);
  assert.equal(adapterKey("openai:a"), adapterKey("openai:b"));
  assert.notEqual(adapterKey("openai-compatible:ollama/a"), adapterKey("openai-compatible:vllm/a"));
});

test("registry: credentials per provider; values never read beyond presence", async () => {
  assert.deepEqual((await credentialFor("openai:x")).envVars, ["OPENAI_API_KEY"]);
  assert.deepEqual((await credentialFor("gemini:x")).envVars, ["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
  assert.deepEqual(await credentialFor("openai-compatible:ollama/x"), { key: "openai-compatible:ollama", envVars: [], optional: true });
  const custom = await credentialFor("openai-compatible:box/x", { openaiCompatible: { box: { baseURL: "http://box/v1", apiKeyEnv: "BOX_KEY" } } });
  assert.deepEqual(custom, { key: "openai-compatible:box", envVars: ["BOX_KEY"], optional: false });
  assert.equal(hasCredential(await credentialFor("gemini:x"), { GOOGLE_API_KEY: "k" }), true);
  assert.equal(hasCredential(await credentialFor("gemini:x"), {}), false);
});

test("registry: adapterFor builds each provider's adapter, or fails before any call", async () => {
  const env = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", GEMINI_API_KEY: "g", OPENROUTER_API_KEY: "r" };
  assert.ok((await adapterFor("anthropic:claude-opus-5-5", { env })) instanceof AnthropicAdapter);
  assert.ok((await adapterFor("openai:gpt-6.2-sol", { env })) instanceof OpenAIAdapter);
  assert.ok((await adapterFor("gemini:gemini-4-hydrogen", { env })) instanceof GeminiAdapter);
  const compat = await adapterFor("openai-compatible:openrouter/openai/gpt-6.2-sol", { env });
  assert.ok(compat instanceof OpenAICompatibleAdapter);
  assert.equal(compat.provider, "openai-compatible:openrouter");
  assert.ok((await adapterFor("openai-compatible:ollama/llama3.1:8b", { env: {} })) instanceof OpenAICompatibleAdapter, "local endpoints need no key");
  await assert.rejects(adapterFor("openai:gpt-6.2-sol", { env: {} }), (e: Error) => e instanceof MissingApiKeyError && /OPENAI_API_KEY is not set/.test(e.message));
  await assert.rejects(adapterFor("gemini:x", { env: {} }), /GEMINI_API_KEY is not set.*GOOGLE_API_KEY also works/);
  await assert.rejects(adapterFor("cohere:x", { env }), UnknownProviderError);
});

test("registry: the router dispatches by ref and shares one adapter per key", async () => {
  const seen: string[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body))["model"]);
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200 });
  }) as typeof globalThis.fetch;
  const router = new ModelRouter({ fetch });
  const a = await router.prepare("openai-compatible:ollama/m1");
  assert.equal(await router.prepare("openai-compatible:ollama/m2"), a);
  const base = { system: "", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "x" }] }], tools: [], max_output_tokens: 10 };
  await router.step({ ...base, model: "openai-compatible:ollama/m1" });
  await router.step({ ...base, model: "openai-compatible:ollama/m2" });
  assert.deepEqual(seen, ["m1", "m2"]);
  await assert.rejects(new ModelRouter({ env: {} }).prepare("openai:x"), MissingApiKeyError);
});

test("runtime: a loop (and so a model choice) can only start at a turn boundary", async () => {
  const dangling: Message[] = [
    { role: "user", parts: [{ type: "text", text: "go" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "t", input: {} }, { type: "tool_call", id: "c2", name: "t", input: {} }] },
    { role: "tool", parts: [{ type: "tool_result", call_id: "c1", content: [], is_error: false }] },
  ];
  assert.deepEqual(pendingToolCalls(dangling).map((c) => c.id), ["c2"]);
  const answered = [...dangling.slice(0, 2), { role: "tool" as const, parts: ["c1", "c2"].map((id) => ({ type: "tool_result" as const, call_id: id, content: [], is_error: false })) }];
  assert.deepEqual(pendingToolCalls(answered), []);
  assert.deepEqual(pendingToolCalls([{ role: "user", parts: [{ type: "text", text: "hi" }] }]), []);

  const ctx = new DurableContext(new MemoryJournalStore(), { runId: "run-x" });
  const cfg = { model: "gemini:gemini-4-hydrogen", adapter: new ScriptedAdapter([]), system: "", tools: [], budgets: { max_steps: 1 }, max_output_tokens: 10 };
  await assert.rejects(runLoop(ctx, { ...cfg, messages: dangling }), (e: Error) => e instanceof PendingToolCallsError && /turn boundary/.test(e.message));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tool } from "../src/runtime/tool.ts";
import { CapabilityRegistry, capabilityTool, defineTool } from "../src/tools/index.ts";

type Search = { id: string; query: (q: string) => Promise<string> };
const provider = (id: string, behave: "ok" | "throw" = "ok"): Search => ({
  id,
  async query(q) {
    if (behave === "throw") throw new Error(`${id} is down`);
    return `${id}: ${q}`;
  },
});

function registry() {
  const r = new CapabilityRegistry<Search>();
  r.registerProvider("web.search", provider("brave"), { costUsd: 0.005, requiresKey: "BRAVE_API_KEY" });
  r.registerProvider("web.search", provider("tavily"), { costUsd: 0.008, priority: 5, requiresKey: "TAVILY_API_KEY" });
  r.registerProvider("web.search", provider("exa"), { costUsd: 0.005, priority: 9, requiresKey: ["EXA_API_KEY"] });
  r.registerProvider("web.search", provider("duckduckgo"), { costUsd: 0 });
  r.registerProvider("web.search", provider("local-cache"), { costUsd: 0, priority: 1 });
  return r;
}

const allKeys = { BRAVE_API_KEY: "b", TAVILY_API_KEY: "t", EXA_API_KEY: "e" };

test("capabilities: order is user-configured, then lowest cost, then priority, then id", () => {
  const r = registry();
  assert.deepEqual(r.resolve("web.search", { env: allKeys }).chain.map((p) => p.id), ["local-cache", "duckduckgo", "exa", "brave", "tavily"]);
  // The user's own configured providers win, in the user's order, whatever they cost.
  assert.deepEqual(r.resolve("web.search", { env: allKeys, configured: ["tavily", "brave"] }).chain.map((p) => p.id), ["tavily", "brave", "local-cache", "duckduckgo", "exa"]);
});

test("capabilities: providers without their key, over the cost cap or denied are skipped with a reason", () => {
  const r = registry();
  const res = r.resolve("web.search", { env: { BRAVE_API_KEY: "b", TAVILY_API_KEY: "" }, configured: ["exa"], maxCostUsd: 0.006, deny: ["local-cache"] });
  assert.deepEqual(res.chain.map((p) => p.id), ["duckduckgo", "brave"]);
  assert.deepEqual(res.skipped, [
    { id: "exa", reason: "missing key EXA_API_KEY" },
    { id: "local-cache", reason: "denied by policy" },
    { id: "tavily", reason: "missing key TAVILY_API_KEY" },
  ]);
  assert.deepEqual(r.resolve("image.generate", {}).chain, []);
  assert.deepEqual(r.capabilities(), ["web.search"]);
});

test("capabilities: call falls back along the chain and reports every attempt", async () => {
  const r = new CapabilityRegistry<Search>();
  r.registerProvider("web.search", provider("first", "throw"), { costUsd: 0 });
  r.registerProvider("web.search", provider("second"), { costUsd: 0.01 });
  r.registerProvider("web.search", provider("third"), { costUsd: 0.02 });
  const out = await r.call("web.search", {}, (p) => p.query("q"));
  assert.equal(out.value, "second: q");
  assert.equal(out.provider.id, "second");
  assert.deepEqual(out.attempts, [{ id: "first", ok: false, error: "first is down" }, { id: "second", ok: true }]);

  const dead = new CapabilityRegistry<Search>();
  dead.registerProvider("web.search", provider("a", "throw"), {});
  dead.registerProvider("web.search", provider("b", "throw"), { requiresKey: "B_KEY" });
  await assert.rejects(dead.call("web.search", { env: {} }, (p) => p.query("q")), /web\.search: every provider failed \(a: a is down\); skipped b \(missing key B_KEY\)/);
});

test("capabilities: re-registering a provider id replaces it", () => {
  const r = new CapabilityRegistry<Search>();
  r.registerProvider("web.search", provider("a"), { costUsd: 1 });
  r.registerProvider("web.search", provider("a"), { costUsd: 0 });
  assert.equal(r.resolve("web.search", {}).chain.length, 1);
});

test("capabilities: capabilityTool gives the model one task-named tool backed by the provider chain", async () => {
  const backing = (id: string, fails: boolean): Tool<{ query: string }> =>
    defineTool<{ query: string }>({
      name: `${id}.web_search`,
      description: `${id} search`,
      input: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      effect: "idempotent_external",
      async run({ query }) {
        return fails ? { content: `${id} rate limited`, is_error: true } : `${id} results for ${query}`;
      },
    });
  const r = new CapabilityRegistry<Tool<{ query: string }>>({ idOf: (t) => t.spec.name.split(".")[0]! });
  r.registerProvider("web.search", backing("cheap", true), { costUsd: 0 });
  r.registerProvider("web.search", backing("pricey", false), { costUsd: 0.01 });
  const tool = capabilityTool(r, "web.search", {
    description: "Search the web.",
    input: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    examples: [{ query: "node release" }],
    effect: "idempotent_external",
    policy: {},
  });
  assert.equal(tool.spec.name, "web.search");
  const out = await tool.run({ query: "x" }, { key: "k" });
  assert.equal(out.content, "pricey results for x");
  const none = capabilityTool(new CapabilityRegistry<Tool<{ query: string }>>(), "web.search", { description: "d", input: { type: "object" }, effect: "pure", policy: {} });
  const err = await none.run({ query: "x" }, { key: "k" });
  assert.equal(err.is_error, true);
  assert.match(err.content, /No provider .*\nFix: /);
});

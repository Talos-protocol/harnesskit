import assert from "node:assert/strict";
import { test } from "node:test";
import { ScriptedAdapter } from "../src/adapters/scripted.ts";
import { userMessage } from "../src/core/types.ts";
import { DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { turn } from "../src/kernel/index.ts";
import { runLoop } from "../src/runtime/loop.ts";
import { toolSpec, type Tool } from "../src/runtime/tool.ts";

/*
 * Loop assists (model-neutral, opt-in): doom-loop detection, a step-budget
 * warning, and a reasoning-effort schedule. They are deterministic given the
 * history, so a replay sends the same requests.
 */

let runs = 0;
const look: Tool = { spec: toolSpec({ name: "look", description: "look", input_schema: { type: "object", properties: { at: { type: "string" } } } }), async run() { runs++; return { content: "nothing new" }; } };
const fail: Tool = { spec: toolSpec({ name: "boom", description: "boom", input_schema: { type: "object", properties: {} } }), async run() { return { content: "it broke", is_error: true }; } };
const finish: Tool = { spec: toolSpec({ name: "submit_it", description: "submit", input_schema: { type: "object", properties: {} } }), terminal: true, async run() { return { content: "ok" }; } };
const cfg = (adapter: ScriptedAdapter, max: number, assist: object) => ({ model: "scripted:test", adapter, system: "s", messages: [userMessage("go")], tools: [look, fail, finish], budgets: { max_steps: max }, max_output_tokens: 100, redact: false as const, assist });
const lastText = (req: { messages: { parts: { type: string; text?: string; content?: { text?: string }[]; is_error?: boolean }[] }[] }) => JSON.stringify(req.messages.at(-1));

test("doom loop: the third identical consecutive call is not run; the model is told to change approach", async () => {
  runs = 0;
  const same = (id: string) => turn.call(id, "look", { at: "x" });
  const adapter = new ScriptedAdapter([same("a"), same("b"), same("c"), turn.call("d", "look", { at: "y" }), same("e"), turn.call("f", "submit_it", {})]);
  const store = new MemoryJournalStore();
  const r = await runLoop(new DurableContext(store, { runId: "r" }), cfg(adapter, 10, { doomLoop: 3 }));
  assert.equal(r.outcome, "submitted");
  assert.equal(runs, 4, "a, b, d and e ran; c did not");
  assert.match(lastText(adapter.requests[3]!), /same call 3 times[\s\S]*different/i);
  assert.ok(store.events.some((e) => e.type === "budget.warning" && e.data["kind"] === "repeated_call"));
});

test("budget warning: with few steps left the tool result says how many remain and names the submit tool", async () => {
  const adapter = new ScriptedAdapter([turn.call("a", "look", { at: "1" }), turn.call("b", "look", { at: "2" }), turn.call("c", "look", { at: "3" }), turn.call("d", "submit_it", {})]);
  const r = await runLoop(new DurableContext(new MemoryJournalStore(), { runId: "r" }), cfg(adapter, 4, { budgetWarning: { at: 2, submit: "submit_it" } }));
  assert.equal(r.outcome, "submitted");
  assert.doesNotMatch(lastText(adapter.requests[1]!), /steps? left/);
  assert.match(lastText(adapter.requests[2]!), /2 steps left[\s\S]*submit_it/);
  assert.match(lastText(adapter.requests[3]!), /1 step left/);
});

test("effort schedule: the first step and the step after a failure think hard; routine steps do not", async () => {
  const adapter = new ScriptedAdapter([turn.call("a", "look", { at: "1" }), turn.call("b", "boom", {}), turn.call("c", "look", { at: "2" }), turn.call("d", "submit_it", {})]);
  await runLoop(new DurableContext(new MemoryJournalStore(), { runId: "r" }), cfg(adapter, 6, { effort: { plan: "high", routine: "low" } }));
  assert.deepEqual(adapter.requests.map((q) => q.reasoning?.effort), ["high", "low", "high", "low"]);
});

test("without assists the loop sends exactly what it did before", async () => {
  const adapter = new ScriptedAdapter([turn.call("a", "look", { at: "x" }), turn.call("b", "look", { at: "x" }), turn.call("c", "look", { at: "x" }), turn.call("d", "submit_it", {})]);
  runs = 0;
  await runLoop(new DurableContext(new MemoryJournalStore(), { runId: "r" }), { ...cfg(adapter, 4, {}), assist: undefined });
  assert.equal(runs, 3);
  assert.equal(adapter.requests[0]!.reasoning, undefined);
  assert.doesNotMatch(lastText(adapter.requests[3]!), /left|same call/);
});

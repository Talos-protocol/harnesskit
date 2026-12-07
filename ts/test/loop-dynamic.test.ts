import assert from "node:assert/strict";
import { test } from "node:test";
import { ScriptedAdapter } from "../src/adapters/scripted.ts";
import { userMessage, type Message } from "../src/core/types.ts";
import { DurableContext } from "../src/durable/context.ts";
import { MemoryJournalStore } from "../src/durable/journal.ts";
import { turn } from "../src/kernel/index.ts";
import { runLoop } from "../src/runtime/loop.ts";
import { toolSpec, type Tool } from "../src/runtime/tool.ts";

/* runtime/loop.ts: tools that change during a loop, and a per-step context hook. */

const echo = (name: string): Tool => ({
  spec: toolSpec({ name, description: `echo ${name}`, input_schema: { type: "object", properties: {} } }),
  async run() {
    return { content: `${name} ran` };
  },
});

const finish: Tool = { ...echo("task_finish"), terminal: true };

test("tools given as a function are read every step: a tool added mid-loop is offered and callable", async () => {
  const offered: Tool[] = [echo("tool_load"), finish];
  const loader: Tool = {
    ...offered[0]!,
    async run() {
      offered.push(echo("late_tool"));
      return { content: "loaded late_tool" };
    },
  };
  offered[0] = loader;
  const adapter = new ScriptedAdapter([turn.call("c1", "tool_load", {}), turn.call("c2", "late_tool", {}), turn.call("c3", "task_finish", {})]);
  const ctx = new DurableContext(new MemoryJournalStore(), { runId: "r" });
  const seen: number[] = [];
  const r = await runLoop(ctx, {
    model: "scripted:test",
    adapter,
    system: "s",
    messages: [userMessage("go")],
    tools: (msgs) => {
      seen.push(msgs.length);
      return [...offered];
    },
    budgets: { max_steps: 5 },
    max_output_tokens: 100,
    redact: false,
  });
  assert.equal(r.outcome, "submitted");
  assert.deepEqual(adapter.requests[0]!.tools.map((t) => t.name), ["task_finish", "tool_load"]);
  assert.deepEqual(adapter.requests[1]!.tools.map((t) => t.name), ["late_tool", "task_finish", "tool_load"]);
  const lateResult = r.messages[4]!.parts[0]!;
  assert.equal(lateResult.type === "tool_result" && lateResult.content[0]!.text, "late_tool ran");
  assert.deepEqual(seen, [1, 3, 5], "the function sees the history before each step");
});

test("a static tool array behaves as before: a tool that is not offered is unknown", async () => {
  const adapter = new ScriptedAdapter([turn.call("c1", "late_tool", {}), turn.call("c2", "task_finish", {})]);
  const ctx = new DurableContext(new MemoryJournalStore(), { runId: "r" });
  const r = await runLoop(ctx, { model: "scripted:test", adapter, system: "s", messages: [userMessage("go")], tools: [finish], budgets: { max_steps: 5 }, max_output_tokens: 100, redact: false });
  const p = r.messages[2]!.parts[0]!;
  assert.equal(p.type === "tool_result" && p.content[0]!.text, "Unknown tool: late_tool");
});

test("the context hook compiles each request; compacted history is adopted; appended keeps the full transcript", async () => {
  const adapter = new ScriptedAdapter([turn.call("c1", "tool_a", {}), turn.call("c2", "tool_a", {}), turn.call("c3", "task_finish", {})]);
  const ctx = new DurableContext(new MemoryJournalStore(), { runId: "r" });
  let calls = 0;
  const r = await runLoop(ctx, {
    model: "scripted:test",
    adapter,
    system: "base",
    messages: [userMessage("go")],
    tools: [echo("tool_a"), finish],
    budgets: { max_steps: 5 },
    max_output_tokens: 100,
    redact: false,
    async context(history: Message[]) {
      calls++;
      // On the third step, "compact" everything after the task into one summary line.
      if (history.length === 5) return { system: `compiled ${calls}`, messages: [userMessage("go\n\n[summary]")], compacted: true, prefixLength: 3 };
      return { system: `compiled ${calls}`, messages: history, prefixLength: 3 };
    },
  });
  assert.equal(r.outcome, "submitted");
  assert.deepEqual(adapter.requests.map((q) => q.system), ["compiled 1", "compiled 2", "compiled 3"]);
  assert.equal(adapter.requests[2]!.messages.length, 1, "the compacted history was sent");
  assert.deepEqual(adapter.requests[0]!.provider_options, { harnesskit: { cache_prefix_chars: 3 } });
  assert.equal(r.messages.length, 3, "compacted history + the last call and its result");
  assert.equal(r.appended.length, 6, "every model turn and tool result of this loop");
});

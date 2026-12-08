import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StepRequest, StepResult } from "../src/core/types.ts";
import { defineHarness, DONE, HarnessSession, runEmbedded, turn } from "../src/kernel/index.ts";
import { embeddedSkillText } from "../src/kernel/integration.ts";
import { toolSpec } from "../src/runtime/tool.ts";

/*
 * Found on a public benchmark with a model other than the one the harness was
 * built with (MuSiQue on Gemini 3 Flash): in embedded mode the skills told the
 * model to call host-mode MCP tools (hk_open, hk_call_tool, hk_submit) that do
 * not exist there, and a phase whose model stopped (or ran out of steps)
 * without calling its submit tool failed the whole run.
 */

const tmp = () => mkdtempSync(join(tmpdir(), "hk-emb-submit-"));

test("embedded skills: host-mode hk_* calls are rewritten to the tools the phase has", () => {
  const body = [
    "Call `hk_status(run_id)`. Read `case.repro`.",
    'Report it: `hk_call_tool(run_id, "task_submit", {"task_id": "<task>"}, request_id)` in host mode.',
    "Call `hk_submit(run_id, decision, request_id)`.",
    'Start with `hk_open("coding", {"task": "<brief>"})`, then `hk_verify(run_id)` and `hk_finish(run_id, request_id)`.',
  ].join("\n");
  const out = embeddedSkillText([{ name: "s", body } as never], "submit_decision");
  assert.doesNotMatch(out, /hk_(open|status|submit|call_tool|verify|finish)/);
  assert.match(out, /`submit_decision`/);
  assert.match(out, /`task_submit`/);
  assert.match(out, /no hk_\* tools/i);
});

function harness() {
  return defineHarness<object, { answer?: string }, object>({
    name: "nudge",
    version: "1",
    case: () => ({}),
    state: () => ({}),
    start: "only",
    phases: {
      only: {
        instructions: "Answer.",
        brief: () => "go",
        tools: () => [{ spec: toolSpec({ name: "look", description: "Look.", input_schema: { type: "object", properties: {} }, annotations: { read_only: true }, effect: "pure" }), async run() { return { content: "nothing" }; } }],
        submit: { name: "submit_answer", description: "Submit.", schema: { properties: { answer: { type: "string" } }, required: ["answer"] } },
        budgets: { maxSteps: 2 },
        next: (s, p: { answer: string }) => {
          s.case.set("answer", p.answer);
          return DONE;
        },
      },
    },
  });
}

function scripted(turns: ((req: StepRequest) => StepResult)[]) {
  const seen: StepRequest[] = [];
  return { seen, adapter: { provider: "scripted", async step(req: StepRequest) { seen.push(structuredClone(req)); return turns[seen.length - 1]!(req); } } };
}

test("a phase whose model ends its turn without submitting gets a submit-only nudge, and its submission is accepted", async () => {
  const repo = tmp();
  const { seen, adapter } = scripted([() => turn.say("The answer is 42."), () => turn.call("c1", "submit_answer", { answer: "42" })]);
  const s = await HarnessSession.open(harness(), { repo, input: {}, driver: "embedded", redaction: false });
  const out = await runEmbedded(s, { roles: { main: { model: "scripted:test", adapter } } });
  assert.equal(out.state, "succeeded", JSON.stringify(out));
  assert.equal(s.status().case["answer"], "42");
  assert.deepEqual(seen[1]!.tools.map((t) => t.name), ["submit_answer"], "only the submit tool is offered after the nudge");
  const last = seen[1]!.messages.at(-1)!;
  assert.match(last.parts.map((p) => (p.type === "text" ? p.text : "")).join(""), /submit_answer/);
  rmSync(repo, { recursive: true, force: true });
});

test("a phase that runs out of steps without submitting gets the same nudge; two ignored nudges still fail", async () => {
  const repo = tmp();
  const look = (id: string) => () => turn.call(id, "look", {});
  const ok = scripted([look("a"), look("b"), () => turn.call("c", "submit_answer", { answer: "x" })]);
  const s1 = await HarnessSession.open(harness(), { repo, input: {}, driver: "embedded", redaction: false, runId: "r1" });
  assert.equal((await runEmbedded(s1, { roles: { main: { model: "scripted:test", adapter: ok.adapter } } })).state, "succeeded");

  const stubborn = scripted([look("a"), look("b"), () => turn.say("no"), () => turn.say("still no"), () => turn.say("never")]);
  const s2 = await HarnessSession.open(harness(), { repo, input: {}, driver: "embedded", redaction: false, runId: "r2" });
  const out2 = await runEmbedded(s2, { roles: { main: { model: "scripted:test", adapter: stubborn.adapter } } });
  assert.equal(out2.state, "failed");
  assert.ok(stubborn.seen.length <= 4, `bounded: ${stubborn.seen.length} model calls`);
  rmSync(repo, { recursive: true, force: true });
});

test("a harness's `loop` assists reach the model loop: effort schedule, budget warning naming the submit tool", async () => {
  const repo = tmp();
  const base = harness().spec;
  const h = defineHarness<object, { answer?: string }, object>({ ...base, loop: () => ({ doomLoop: 3, budgetWarning: { at: 1 }, effort: { plan: "high", routine: "medium" } }) });
  const { seen, adapter } = scripted([() => turn.call("a", "look", {}), () => turn.call("c", "submit_answer", { answer: "x" })]);
  const s = await HarnessSession.open(h, { repo, input: {}, driver: "embedded", redaction: false });
  assert.equal((await runEmbedded(s, { roles: { main: { model: "scripted:test", adapter } } })).state, "succeeded");
  assert.deepEqual(seen.map((q) => q.reasoning?.effort), ["high", "medium"]);
  assert.match(JSON.stringify(seen[1]!.messages.at(-1)), /1 step left[\s\S]*submit_answer/);
  rmSync(repo, { recursive: true, force: true });
});

test("embedded submit: a payload that breaks the schema is refused with the reason (no crash in a gate); a JSON- or Python-quoted list is repaired", async () => {
  const { coercePayload } = await import("../src/kernel/schema.ts");
  const schema = { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { t: { type: "string" } } } }, n: { type: "number" } }, required: ["items"] };
  assert.deepEqual(coercePayload(schema, { items: '[{"t": "a"}]', n: "3" }), { items: [{ t: "a" }], n: 3 });
  assert.deepEqual(coercePayload(schema, { items: "[{'t': 'it\\'s', 'ok': True, 'x': None}]" }), { items: [{ t: "it's", ok: true, x: null }] });
  assert.deepEqual(coercePayload(schema, { items: "not a list" }), { items: "not a list" }, "unrepairable values are left for validation to report");

  const repo = tmp();
  const h = defineHarness<object, { got?: unknown }, object>({
    name: "strict", version: "1", case: () => ({}), state: () => ({}), start: "only",
    phases: { only: { instructions: "x", brief: () => "go", submit: { name: "submit_list", description: "s", schema: { properties: { items: { type: "array", items: { type: "string" } } }, required: ["items"] } }, budgets: { maxSteps: 4 }, next: (s, p: { items: string[] }) => (s.case.set("got", p.items.map((x) => x.toUpperCase())), DONE) } },
  });
  const { seen, adapter } = scripted([() => turn.call("a", "submit_list", { items: 42 }), () => turn.call("b", "submit_list", { items: '["x", "y"]' })]);
  const s = await HarnessSession.open(h, { repo, input: {}, driver: "embedded", redaction: false });
  assert.equal((await runEmbedded(s, { roles: { main: { model: "scripted:test", adapter } } })).state, "succeeded");
  assert.match(JSON.stringify(seen[1]!.messages.at(-1)), /items must be array, got number/);
  assert.deepEqual(s.status().case["got"], ["X", "Y"]);
  rmSync(repo, { recursive: true, force: true });
});

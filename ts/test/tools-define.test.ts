import assert from "node:assert/strict";
import { test } from "node:test";
import { createRedactor } from "../src/runtime/redact.ts";
import { effectOf } from "../src/runtime/tool.ts";
import { defineTool, fail, ToolError, validateToolName, type DefineToolInit } from "../src/tools/index.ts";

const ctx = { key: "run:1" };

type In = { text: string };
const echo = (extra: Partial<DefineToolInit<In>> = {}) =>
  defineTool<In>({
    name: "demo_text_echo",
    description: "Echo text back.",
    input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    examples: [{ text: "hello" }],
    effect: "pure",
    async run({ text }) {
      return { content: text };
    },
    ...extra,
  });

test("tools: names are namespaced ns_resource_action, safe on every provider wire", () => {
  for (const ok of ["repro_run", "code_view", "tool_search", "web_page_fetch", "a1_b2_c3"]) assert.doesNotThrow(() => validateToolName(ok), ok);
  for (const bad of ["run", "code.view", "Code_view", "code_View", "code__view", "code_view_", "_view", "code-x_view", `ns_${"a".repeat(64)}`]) {
    assert.throws(() => validateToolName(bad), /namespace_resource_action/, bad);
  }
  assert.throws(() => echo({ name: "echo" }), /Rename it/);
});

test("tools: examples (1-5) are validated and rendered into the spec", () => {
  const t = echo({ examples: [{ text: "hello" }, { text: "two words" }] });
  assert.match(t.spec.description, /^Echo text back\.\n\nExamples:\n- \{"text":"hello"\}\n- \{"text":"two words"\}$/);
  assert.throws(() => echo({ examples: [] }), /1.5 examples/);
  assert.throws(() => echo({ examples: Array.from({ length: 6 }, (_, i) => ({ text: String(i) })) }), /1.5 examples/);
  assert.throws(() => echo({ examples: [{} as { text: string }] }), /example 1 .*missing required field "text"/);
  const none = echo({ examples: undefined });
  assert.equal(none.spec.description, "Echo text back.");
});

test("tools: the effect class sets spec.effect and consistent annotations", () => {
  const cases = [
    ["pure", { read_only: true, idempotent: true, open_world: false }, "read"],
    ["sandbox", { read_only: false, idempotent: false, open_world: false }, "write"],
    ["idempotent_external", { read_only: false, idempotent: true, open_world: true }, "write"],
    ["external", { read_only: false, idempotent: false, open_world: true }, "write"],
  ] as const;
  for (const [effect, ann, permission] of cases) {
    const t = echo({ effect });
    assert.equal(t.spec.effect, effect);
    assert.equal(effectOf(t.spec), effect);
    assert.equal(t.spec.permission, permission);
    for (const [k, v] of Object.entries(ann)) assert.equal(t.spec.annotations[k as keyof typeof ann], v, `${effect}.${k}`);
  }
});

test("tools: responseFormat adds response_format and defaults it to concise", async () => {
  const seen: unknown[] = [];
  const t = echo({
    responseFormat: true,
    async run(input) {
      seen.push(input.response_format);
      return { content: input.text };
    },
  });
  const props = t.spec.input_schema["properties"] as Record<string, { enum?: string[] }>;
  assert.deepEqual(props["response_format"]?.enum, ["concise", "detailed"]);
  assert.deepEqual(t.spec.input_schema["required"], ["text"], "response_format stays optional");
  await t.run({ text: "a" }, ctx);
  await t.run({ text: "a", response_format: "detailed" } as In, ctx);
  assert.deepEqual(seen, ["concise", "detailed"]);
  assert.equal(echo().spec.input_schema["properties"] && "response_format" in (echo().spec.input_schema["properties"] as object), false);
});

test("tools: errors come back as is_error outputs that name the fix", async () => {
  const thrower = (err: unknown) => echo({ async run() { throw err; } });
  const a = await thrower(new ToolError("No such file: a.ts.", "Call code.search to find the file first.")).run({ text: "x" }, ctx);
  assert.deepEqual(a, { content: "Error: No such file: a.ts.\nFix: Call code.search to find the file first.", is_error: true });

  const b = await thrower(new Error("boom")).run({ text: "x" }, ctx);
  assert.equal(b.is_error, true);
  assert.match(b.content, /^Error: boom\nFix: .*demo_text_echo.*\{"text":"hello"\}/s);

  const c = await echo().run({} as { text: string }, ctx);
  assert.equal(c.is_error, true);
  assert.match(c.content, /missing required field "text"\.\nFix: .*\{"text":"hello"\}/s);

  const d = await echo().run({ text: 42 } as unknown as { text: string }, ctx);
  assert.match(d.content, /field "text" must be a string/);

  const e = await echo({ async run() { return fail("Port 3000 is busy.", "Pass a different port."); } }).run({ text: "x" }, ctx);
  assert.deepEqual(e, { content: "Error: Port 3000 is busy.\nFix: Pass a different port.", is_error: true });
});

test("tools: every output is redacted, including errors and reconciled results", async () => {
  const fake = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const leaky = echo({
    async run({ text }) {
      if (text === "throw") throw new Error(`auth failed for ${fake}`);
      return `token=${fake} and custom=hunter2-super-secret`;
    },
    async reconcile() {
      return { content: `prior ${fake}` };
    },
    redact: createRedactor({ env: {}, secrets: { custom: "hunter2-super-secret" } }),
  });
  const ok = await leaky.run({ text: "x" }, ctx);
  assert.equal(ok.content, "token=[REDACTED:github_token] and custom=[REDACTED:custom]");
  const err = await leaky.run({ text: "throw" }, ctx);
  assert.ok(!err.content.includes(fake) && err.content.includes("[REDACTED:github_token]"));
  assert.equal((await leaky.reconcile!("k"))?.content, "prior [REDACTED:github_token]");

  // Default redactor: built-in key formats are redacted with no options at all.
  const dflt = echo({ async run() { return `key ${fake}`; } });
  assert.equal((await dflt.run({ text: "x" }, ctx)).content, "key [REDACTED:github_token]");
});

test("tools: terminal, timeout and max_result_chars pass through", () => {
  const t = echo({ terminal: true, timeoutMs: 5000, maxResultChars: 100 });
  assert.equal(t.terminal, true);
  assert.equal(t.spec.timeout_ms, 5000);
  assert.equal(t.spec.max_result_chars, 100);
});

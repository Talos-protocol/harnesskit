import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager, TOOL_NAMES } from "../src/serve/index.ts";
import { ADD_TEST, call, codingFixture, connect, INTAKE, LOCALIZATION, lookup, readJson, TASK, tempRepo, tinyHarness } from "./serve-helpers.ts";

/*
 * The MCP server (doc 16 §3.9) over the SDK's in-memory transport: an
 * in-process client drives HarnessSession through hk_* tools.
 */

const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").length : 0);

test("serve: the tool list is fixed, ordered and strict", async () => {
  const repo = tempRepo("serve-list");
  const client = await connect(new SessionManager({ root: repo, harnesses: lookup({ tiny: tinyHarness(repo) }) }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), [...TOOL_NAMES]);
  assert.deepEqual(TOOL_NAMES, ["hk_open", "hk_status", "hk_call_tool", "hk_submit", "hk_verify", "hk_finish"]);
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name} is strict`);
    assert.equal(t.annotations?.destructiveHint, false);
  }
  assert.equal(tools.find((t) => t.name === "hk_status")?.annotations?.readOnlyHint, true);
  assert.match(tools[0]!.description ?? "", /tiny/, "hk_open names the registered harnesses");
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

test("serve: open → status → call_tool → submit (gate fail, then pass) → finish", async () => {
  const repo = tempRepo("serve-flow");
  const manager = new SessionManager({ root: repo, harnesses: lookup({ tiny: tinyHarness(repo) }), redaction: false });
  const client = await connect(manager);
  const notes = join(repo, "notes.txt");

  const unknown = await call(client, "hk_open", { harness: "nope", input: {} });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /Unknown harness "nope".*Registered: tiny/);
  const badInput = await call(client, "hk_open", { harness: "tiny", input: { goal: 1 } });
  assert.equal(badInput.isError, true);
  assert.match(badInput.text, /input/);

  const opened = await call(client, "hk_open", { harness: "tiny", input: { task: "write it" }, run_id: "r1" });
  assert.equal(opened.isError, false, opened.text);
  assert.equal(opened.data.run_id, "r1");
  assert.equal(opened.data.phase, "draft");
  assert.match(opened.data.instructions, /Write a draft/, "open returns the full phase view");
  assert.equal(opened.data.tools[0].name, "note_write");
  assert.deepEqual(readJson(join(repo, ".harness/active.json")), { run_id: "r1", harness: "tiny", phase: "draft", label: "draft", attempt: 1, state: "active" });

  const status = await call(client, "hk_status", { run_id: "r1" });
  assert.equal(status.isError, false);
  assert.ok(status.text.length < 4000, `compact status is ${status.text.length} chars`);
  assert.equal(status.data.phase, "draft");
  assert.equal(status.data.brief, "Task: write it");
  assert.deepEqual(status.data.tools, ["note_write"]);
  assert.deepEqual(status.data.complete_by.gates, ["says_ok"]);
  assert.equal(status.data.complete_by.tool, "hk_submit");
  assert.deepEqual(status.data.complete_by.required, ["text"]);

  // call_tool: runs once; a retry with the same request id returns the recorded result.
  const c1 = await call(client, "hk_call_tool", { run_id: "r1", tool: "note_write", args: { text: "hello" }, request_id: "c1" });
  assert.equal(c1.isError, false);
  assert.equal(c1.data.content, "written");
  assert.deepEqual(await call(client, "hk_call_tool", { run_id: "r1", tool: "note_write", args: { text: "hello" }, request_id: "c1" }), c1);
  assert.equal(lines(notes), 1, "executed once");
  const conflict = await call(client, "hk_call_tool", { run_id: "r1", tool: "note_write", args: { text: "other" }, request_id: "c1" });
  assert.equal(conflict.isError, true);
  assert.match(conflict.text, /request_id c1 was already used for a different request.*new unique request_id/);
  const denied = await call(client, "hk_call_tool", { run_id: "r1", tool: "note_write", args: { text: "x", path: "secret.txt" }, request_id: "c2" });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /Denied: secret.txt is off limits/);
  const noTool = await call(client, "hk_call_tool", { run_id: "r1", tool: "shell", args: {}, request_id: "c3" });
  assert.equal(noTool.isError, true);
  assert.match(noTool.text, /not available in the draft phase. Available: note_write/);

  // submit: schema rejection, gate failure with feedback, then a pass.
  const rejected = await call(client, "hk_submit", { run_id: "r1", payload: { words: 1 }, request_id: "s0" });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.data.status, "rejected");
  const failed = await call(client, "hk_submit", { run_id: "r1", payload: { text: "nope" }, request_id: "s1" });
  assert.equal(failed.isError, true);
  assert.equal(failed.data.status, "feedback");
  assert.match(failed.text, /The draft must say ok/);
  const after = await call(client, "hk_status", { run_id: "r1" });
  assert.equal(after.data.attempt, 2);
  assert.equal(after.data.last_feedback, "The draft must say ok.");
  assert.deepEqual(after.data.gates, ["draft/says_ok: fail"]);
  const passed = await call(client, "hk_submit", { run_id: "r1", payload: { text: "ok then" }, request_id: "s2" });
  assert.equal(passed.isError, false, passed.text);
  assert.equal(passed.data.status, "accepted");
  assert.equal(passed.data.next.phase, "polish", "an accepted submit returns the next phase's view");
  assert.equal(passed.data.next.brief, "Polish: ok then");
  assert.equal(readJson(join(repo, ".harness/active.json")).phase, "polish");

  const verify = await call(client, "hk_verify", { run_id: "r1" });
  assert.equal(verify.isError, false);
  assert.equal(verify.data.ok, true);

  const done = await call(client, "hk_submit", { run_id: "r1", payload: { done: true }, request_id: "s3" });
  assert.equal(done.data.status, "accepted");
  assert.equal(done.data.state, "succeeded");
  assert.equal(existsSync(join(repo, ".harness/active.json")), false, "an ended run is no longer active");
  const fin = await call(client, "hk_finish", { run_id: "r1", request_id: "f1" });
  assert.equal(fin.isError, false);
  assert.equal(fin.data.state, "succeeded");
  const late = await call(client, "hk_call_tool", { run_id: "r1", tool: "note_write", args: { text: "late" }, request_id: "c9" });
  assert.equal(late.isError, true);
  assert.match(late.text, /the run is succeeded/);

  const missing = await call(client, "hk_status", { run_id: "nope" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Unknown run_id "nope".*hk_open/);
  const traversal = await call(client, "hk_status", { run_id: "../../etc" });
  assert.equal(traversal.isError, true);
  assert.match(traversal.text, /run_id/);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

test("serve: durable sessions reopen by run id after a server restart", async () => {
  const repo = tempRepo("serve-restart");
  const harnesses = lookup({ tiny: tinyHarness(repo) });
  let client = await connect(new SessionManager({ root: repo, harnesses, redaction: false }));
  await call(client, "hk_open", { harness: "tiny", input: { task: "t" } });
  assert.equal(readJson(join(repo, ".harness/active.json")).run_id, "tiny-default", "default run id from the harness");
  const first = await call(client, "hk_call_tool", { run_id: "tiny-default", tool: "note_write", args: { text: "a" }, request_id: "c1" });
  await call(client, "hk_submit", { run_id: "tiny-default", payload: { text: "bad" }, request_id: "s1" });
  const before = (await call(client, "hk_status", { run_id: "tiny-default" })).data;
  await client.close();

  // A new process: nothing in memory.
  client = await connect(new SessionManager({ root: repo, harnesses, redaction: false }));
  assert.deepEqual((await call(client, "hk_status", { run_id: "tiny-default" })).data, before);
  assert.deepEqual(await call(client, "hk_call_tool", { run_id: "tiny-default", tool: "note_write", args: { text: "a" }, request_id: "c1" }), first);
  assert.equal(lines(join(repo, "notes.txt")), 1, "the retried call was not re-executed");
  // hk_open with the same run id resumes rather than restarting.
  const again = await call(client, "hk_open", { harness: "tiny", input: { task: "t" }, run_id: "tiny-default" });
  assert.equal(again.data.attempt, 2);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

test("serve: a scripted coding run through MCP", async () => {
  const repo = codingFixture();
  const client = await connect(new SessionManager({ root: repo, redaction: false }));
  const opened = await call(client, "hk_open", { harness: "coding", input: { task: TASK, maxVerifyAttempts: 5 }, run_id: "cod" });
  assert.equal(opened.isError, false, opened.text);
  assert.equal(opened.data.phase, "intake");
  const run = (tool: string, args: Record<string, unknown>) => call(client, tool, { run_id: "cod", ...args });

  assert.equal((await run("hk_call_tool", { tool: "code_search", args: { query: "export function add" }, request_id: "i1" })).isError, false);
  assert.equal((await run("hk_submit", { payload: INTAKE, request_id: "i2" })).data.next.phase, "specify");
  writeFileSync(join(repo, "test/add.test.js"), ADD_TEST); // the host's own edit tool
  const spec = await run("hk_submit", { payload: { test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "add(2,3) is -1" }, request_id: "s1" });
  assert.equal(spec.data.next.phase, "localize", spec.text);
  assert.equal((await run("hk_submit", { payload: LOCALIZATION, request_id: "l1" })).data.next.phase, "implement");

  const status = await run("hk_status", {});
  assert.ok(status.text.length < 4000, `compact status is ${status.text.length} chars`);
  assert.deepEqual(status.data.complete_by.gates, ["implementation"]);

  const red = await run("hk_submit", { payload: { summary: "nothing yet" }, request_id: "m1" });
  assert.equal(red.isError, true);
  assert.match(red.text, /Verification failed/);
  writeFileSync(join(repo, "src/math.js"), readFileSync(join(repo, "src/math.js"), "utf8").replace("return a - b;", "return a + b;"));
  const green = await run("hk_submit", { payload: { summary: "add() returns a + b" }, request_id: "m2" });
  assert.equal(green.isError, false, green.text);
  assert.equal(green.data.next.phase, "review.skeptic");
  const review = await run("hk_submit", { payload: { verdict: "approve", issues: [] }, request_id: "r1" });
  assert.equal(review.data.state, "succeeded");
  const fin = await run("hk_finish", { request_id: "f1" });
  assert.equal(fin.data.state, "succeeded");
  assert.equal((fin.data.data.commits as string[]).length, 2);
  await client.close();
  rmSync(repo, { recursive: true, force: true });
});

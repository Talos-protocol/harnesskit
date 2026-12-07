import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Crash } from "../src/durable/context.ts";
import { defineHarness, DONE, HarnessSession } from "../src/kernel/index.ts";
import { toolSpec, type Tool } from "../src/runtime/tool.ts";

/*
 * Guard evaluation without execution (doc 14 §3.4): a host's pre-tool hook
 * opens the run read-only, folds its journal, and asks the current phase's
 * guards about a call it never runs. Nothing is appended, no tool runs, and a
 * request the journal ends inside is left for the process that owns the run.
 */

function counterTool(repo: string): Tool {
  return {
    spec: toolSpec({ name: "bump", description: "Append a line to counter.txt.", input_schema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false }, annotations: { read_only: false, idempotent: false } }),
    async run() {
      appendFileSync(join(repo, "counter.txt"), "x\n");
      return { content: "bumped" };
    },
  };
}

const tiny = (repo: string) =>
  defineHarness<{ task: string }, { notes?: string }, Record<string, never>>({
    name: "tiny",
    version: "0.0.1",
    case: () => ({}),
    state: () => ({}),
    guards: [(call) => ((call.input as { path?: string })?.path === "global.lock" ? { deny: "global.lock is managed by the harness" } : {})],
    start: "draft",
    phases: {
      draft: {
        instructions: "Draft.",
        brief: (s) => `Task: ${s.input.task}`,
        tools: () => [counterTool(repo)],
        guards: [(call) => ((call.input as { path?: string })?.path?.startsWith("test/") ? { deny: "tests are frozen in draft" } : {})],
        submit: { name: "submit_draft", description: "Submit.", schema: { properties: { text: { type: "string" } }, required: ["text"] } },
        budgets: { maxSteps: 5 },
        accept: (s, p: { text: string }) => s.case.set("notes", p.text),
        next: () => DONE,
      },
    },
  });

const journal = (repo: string, runId: string) => readFileSync(join(repo, ".harness/runs", runId, "journal.jsonl"), "utf8");

test("checkGuards: evaluates global and phase guards without running or journaling the call", async () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-guards-"));
  const h = tiny(repo);
  const s = await HarnessSession.open(h, { repo, input: { task: "t" }, runId: "g1", redaction: false });
  const before = journal(repo, "g1");
  assert.deepEqual(await s.checkGuards({ name: "bump", input: { path: "test/a.test.js" } }), { deny: "tests are frozen in draft" });
  assert.deepEqual(await s.checkGuards({ name: "anything", input: { path: "global.lock" } }), { deny: "global.lock is managed by the harness" });
  assert.deepEqual(await s.checkGuards({ name: "bump", input: { path: "src/a.js" } }), {});
  assert.equal(journal(repo, "g1"), before, "nothing journaled");
  assert.equal(existsSync(join(repo, "counter.txt")), false, "nothing ran");

  await s.submit({ text: "done" }, { requestId: "r1" });
  assert.equal(s.active, false);
  assert.deepEqual(await s.checkGuards({ name: "bump", input: { path: "test/a.test.js" } }), {}, "no active phase: no decision");
  rmSync(repo, { recursive: true, force: true });
});

test("readOnly open: folds the journal, appends nothing, refuses requests", async () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-guards-"));
  const h = tiny(repo);
  const s = await HarnessSession.open(h, { repo, input: { task: "t" }, runId: "g2", redaction: false });
  await s.callTool("bump", {}, { requestId: "b1" });
  const before = journal(repo, "g2");

  const ro = await HarnessSession.open(h, { repo, runId: "g2", readOnly: true });
  assert.equal(ro.currentPhase()?.id, "draft");
  assert.deepEqual(ro.status(), s.status());
  assert.deepEqual(await ro.checkGuards({ name: "bump", input: { path: "test/x.js" } }), { deny: "tests are frozen in draft" });
  await assert.rejects(ro.callTool("bump", {}, { requestId: "b2" }), /read-only/);
  await assert.rejects(ro.submit({ text: "x" }, { requestId: "b3" }), /read-only/);
  assert.equal(journal(repo, "g2"), before, "nothing appended");
  assert.equal(readFileSync(join(repo, "counter.txt"), "utf8"), "x\n", "the recorded call was not re-run");

  await assert.rejects(HarnessSession.open(h, { repo, runId: "missing", readOnly: true }), /does not exist/);
  assert.equal(existsSync(join(repo, ".harness/runs/missing")), false, "a read-only open creates nothing");
  rmSync(repo, { recursive: true, force: true });
});

test("readOnly open: a request the journal ends inside is not completed or re-run", async () => {
  const repo = mkdtempSync(join(tmpdir(), "hk-guards-"));
  const h = tiny(repo);
  await HarnessSession.open(h, { repo, input: { task: "t" }, runId: "g3", redaction: false });
  // signal.received, tool.call, activity.started: then the process dies before the tool runs.
  const crashing = await HarnessSession.open(h, { repo, runId: "g3", redaction: false, crashAfterAppends: 3 });
  await assert.rejects(crashing.callTool("bump", {}, { requestId: "b1" }), Crash);
  const before = journal(repo, "g3");
  assert.match(before.trim().split("\n").at(-1)!, /"activity.started"/);

  const ro = await HarnessSession.open(h, { repo, runId: "g3", readOnly: true });
  assert.equal(ro.currentPhase()?.id, "draft");
  assert.deepEqual(await ro.checkGuards({ name: "bump", input: { path: "test/y.js" } }), { deny: "tests are frozen in draft" });
  assert.equal(journal(repo, "g3"), before, "the interrupted request was left alone");
  assert.equal(existsSync(join(repo, "counter.txt")), false, "and its tool did not run");

  // A torn final line (a writer mid-append) is ignored, not truncated.
  writeFileSync(join(repo, ".harness/runs/g3/journal.jsonl"), `${before}{"v":"harnesskit/0.1","partial`);
  await HarnessSession.open(h, { repo, runId: "g3", readOnly: true });
  assert.match(journal(repo, "g3"), /"partial$/, "the reader does not cut a line another process is writing");
  rmSync(repo, { recursive: true, force: true });
});

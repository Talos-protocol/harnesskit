import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalize } from "../src/core/jcs.ts";
import { Crash } from "../src/durable/context.ts";
import { defineHarness, DONE, HarnessSession, PhaseScriptAdapter, runEmbedded, turn, validatePayload, type Harness } from "../src/kernel/index.ts";
import { toolSpec, type Tool } from "../src/runtime/tool.ts";

/* A toy recipe that uses every part of the kernel API, so the kernel is tested apart from the coding recipe. */

type Input = { topic: string };
type Case = { topic: string; title?: string; published?: boolean; result?: string };
type State = { drafts: number };

const notes: Harness<Input, Case, State> = defineHarness<Input, Case, State>({
  name: "notes",
  version: "1.0.0",
  case: (input) => ({ topic: input.topic }),
  state: () => ({ drafts: 0 }),
  manifest: (s) => ({ topic: s.input.topic }),
  async setup(s) {
    await s.step("setup.dir", null, async () => (await s.sandbox.exec("mkdir -p notes")).exit_code, { effect: "sandbox" });
  },
  start: (s) => ({ to: "draft", label: `draft.${s.input.topic}` }),
  guards: [(call) => (call.name === "note_write" && String((call.input as { path?: unknown }).path).includes("..") ? { deny: "no parent paths" } : {})],
  phases: {
    draft: {
      instructions: "Write a note.",
      brief: (s) => `Topic: ${s.input.topic}`,
      tools: (s): Tool[] => [
        {
          spec: toolSpec({
            name: "note_write",
            description: "Write a note file.",
            input_schema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"], additionalProperties: false },
            annotations: { read_only: false, idempotent: true },
            effect: "sandbox",
          }),
          async run({ path, text }: { path: string; text: string }) {
            s.sandbox.writeText(join("notes", path), text);
            return { content: `wrote ${path}` };
          },
        },
      ],
      guards: [(call) => (call.name === "note_write" && !String((call.input as { path?: unknown }).path).endsWith(".md") ? { deny: "notes are .md files" } : {})],
      submit: { name: "submit_note", description: "Submit the note.", schema: { properties: { title: { type: "string", minLength: 1 }, body: { type: "string" } }, required: ["title", "body"] } },
      gates: [
        {
          id: "length",
          async check(s, p: { body: string }) {
            s.state.drafts++;
            const evidence = { chars: p.body.length, writes: s.toolCalls.filter((c) => c.name === "note_write" && !c.is_error).length };
            return p.body.length >= 10 ? { pass: true, evidence } : { pass: false, evidence, feedback: "Too short: write at least 10 characters." };
          },
        },
      ],
      budgets: (profile) => ({ maxSteps: profile === "fast" ? 3 : 6, maxAttempts: 2 }),
      exhausted: (s) => `no acceptable note after ${s.state.drafts} drafts`,
      accept: (s, p: { title: string }) => s.case.set("title", p.title),
      next: () => "publish",
    },
    publish: {
      kind: "code",
      async run(s) {
        await s.step("publish.write", { title: s.case.data.title }, async () => s.sandbox.writeText("notes/PUBLISHED", s.case.data.title ?? ""), { effect: "sandbox" });
        s.case.set("published", true);
        s.event("approval.requested", { action: "announce", title: s.case.data.title });
        return DONE;
      },
    },
  },
  integrity: [
    {
      id: "no_secret",
      async check(s) {
        const hit = await s.step("integrity.no_secret", null, async () => (await s.sandbox.exec("grep -rl SECRET notes || true")).stdout.trim(), { effect: "pure" });
        return { ok: hit === "", details: { files: hit ? hit.split("\n") : [] } };
      },
    },
  ],
  teardown(s, end) {
    s.case.set("result", end.outcome);
    return { drafts: s.state.drafts };
  },
});

const tmp = () => mkdtempSync(join(tmpdir(), "hk-kernel-"));

test("embedded driver: gate feedback continues the conversation; code phases and teardown run", async () => {
  const repo = tmp();
  const adapter = new PhaseScriptAdapter({
    "draft.kernels": [
      turn.call("a", "note_write", { path: "../escape.md", text: "x" }),
      turn.call("b", "note_write", { path: "a.txt", text: "x" }),
      turn.call("c", "note_write", { path: "a.md", text: "hello" }),
      turn.call("d", "submit_note", { title: "Hi", body: "short" }),
      turn.call("e", "submit_note", { title: "Hi", body: "long enough body" }),
    ],
  });
  const s = await HarnessSession.open(notes, { repo, input: { topic: "kernels" }, runId: "e1", driver: "embedded", redaction: false });
  const out = await runEmbedded(s, { roles: { main: { model: "scripted:test", adapter } } });
  assert.deepEqual(out, { state: "succeeded", data: { drafts: 2 } });
  assert.equal(readFileSync(join(repo, "notes/PUBLISHED"), "utf8"), "Hi");
  assert.deepEqual(s.status().case, { topic: "kernels", title: "Hi", published: true, result: "success" });

  const events = s.events();
  const results = events.filter((e) => e.type === "tool.result").map((e) => String(e.data["content"]));
  assert.deepEqual(results.slice(0, 2), ["Denied: no parent paths", "Denied: notes are .md files"], "global guard, then phase guard");
  assert.deepEqual(events.filter((e) => e.type === "verify.result").map((e) => [e.data["phase"], e.data["gate"], e.data["pass"], e.data["chars"], e.data["writes"]]), [["draft.kernels", "length", false, 5, 1], ["draft.kernels", "length", true, 16, 1]]);
  assert.equal(events.find((e) => e.type === "approval.requested")?.data["title"], "Hi");
  assert.deepEqual(events.filter((e) => e.type === "phase.started").length, 2, "one per attempt");
  assert.equal(events[0]?.data["topic"], "kernels");
  assert.equal(events.at(-1)?.type, "run.finished");
  const retry = adapter.seen.at(-1)!;
  assert.match(JSON.stringify(retry.messages.at(-1)), /Too short/, "feedback is the next user turn of the same conversation");
  assert.equal(retry.system, "[phase:draft.kernels]\nWrite a note.");

  // Re-running the driver over the finished journal replays it without calling the model.
  const again = await HarnessSession.open(notes, { repo, input: { topic: "kernels" }, runId: "e1", driver: "embedded", redaction: false });
  assert.deepEqual(await runEmbedded(again, { roles: { main: { model: "scripted:test", adapter: new PhaseScriptAdapter({}) } } }), out);
  rmSync(repo, { recursive: true, force: true });
});

test("attempts are bounded per phase entry; exhaustion fails the run through teardown", async () => {
  const repo = tmp();
  const adapter = new PhaseScriptAdapter({ "draft.t": [turn.call("a", "submit_note", { title: "Hi", body: "1" }), turn.call("b", "submit_note", { title: "Hi", body: "2" })] });
  const s = await HarnessSession.open(notes, { repo, input: { topic: "t" }, runId: "e2", driver: "embedded", redaction: false });
  const out = await runEmbedded(s, { roles: { main: { model: "scripted:test", adapter } } });
  assert.deepEqual(out, { state: "failed", reason: "draft.t: no acceptable note after 2 drafts", data: { drafts: 2 } });
  const last = s.events().at(-1)!;
  assert.deepEqual(last.data, { outcome: "failed", reason: "draft.t: no acceptable note after 2 drafts", drafts: 2 });
  rmSync(repo, { recursive: true, force: true });
});

test("service mode: full-schema validation, integrity checks, abandonment, resume without input", async () => {
  const repo = tmp();
  let s = await HarnessSession.open(notes, { repo, input: { topic: "t" }, runId: "s1", redaction: false });
  const view = s.currentPhase()!;
  assert.equal(view.id, "draft");
  assert.equal(view.label, "draft.t");
  assert.equal(view.brief, "Topic: t");
  assert.deepEqual(view.budgets, { maxSteps: 6, maxAttempts: 2 });
  assert.deepEqual(view.submit.input_schema["required"], ["title", "body"]);

  const empty = await s.submit({ title: "", body: "long enough body" }, { requestId: "1" });
  assert.deepEqual(empty, { status: "rejected", phase: "draft.t", attempt: 1, feedback: "Not accepted: payload.title must be at least 1 characters" });
  const extra = await s.submit({ title: "x", body: "long enough body", tags: [] }, { requestId: "2" });
  assert.match(extra.status === "rejected" ? extra.feedback : "", /payload\.tags is not allowed/);

  assert.equal((await s.callTool("note_write", { path: "a.md", text: "SECRET" }, { requestId: "3" })).content, "wrote a.md");
  const report = await s.verify({ requestId: "4" });
  assert.deepEqual(report, { ok: false, checks: [{ id: "no_secret", ok: false, details: { files: ["notes/a.md"] } }] });

  s = await HarnessSession.open(notes, { repo, runId: "s1" });
  assert.equal(s.input.topic, "t", "input comes from the run dir");
  assert.deepEqual(s.status().gates, [{ phase: "draft.t", gate: "integrity.no_secret", pass: false }]);
  const end = await s.finish({ requestId: "5", reason: "user stopped" });
  assert.deepEqual(end, { state: "abandoned", reason: "user stopped", data: { drafts: 0 } });
  assert.equal(s.status().case.result, "abandoned");
  assert.deepEqual(await s.finish({ requestId: "6" }), end, "finishing again is a no-op");
  rmSync(repo, { recursive: true, force: true });
});

test("service mode survives a crash at every journal position: retried requests converge on the uncrashed run", async () => {
  type Req = (s: HarnessSession) => Promise<unknown>;
  const requests: Req[] = [
    (s) => s.callTool("note_write", { path: "a.md", text: "hello" }, { requestId: "w1" }),
    (s) => s.submit({ title: "Hi", body: "short" }, { requestId: "s1" }),
    (s) => s.callTool("note_write", { path: "b.md", text: "more" }, { requestId: "w2" }),
    (s) => s.verify({ requestId: "v1" }),
    (s) => s.submit({ title: "Hi", body: "long enough body" }, { requestId: "s2" }),
    (s) => s.finish({ requestId: "f1" }),
  ];
  const openSvc = (repo: string, crashAfterAppends?: number) =>
    HarnessSession.open(notes, { repo, input: { topic: "t" }, runId: "c", redaction: false, ...(crashAfterAppends !== undefined ? { crashAfterAppends } : {}) });
  /** A client that retries each request with the same id after the server process dies. */
  async function drive(crashAt?: number) {
    const repo = tmp();
    let crashed = false;
    let s: HarnessSession | undefined;
    while (!s) {
      try {
        s = await openSvc(repo, crashed ? undefined : crashAt);
      } catch (e) {
        if (!(e instanceof Crash)) throw e;
        crashed = true;
      }
    }
    const responses: unknown[] = [];
    for (const req of requests) {
      for (;;) {
        try {
          responses.push(await req(s));
          break;
        } catch (e) {
          if (!(e instanceof Crash)) throw e;
          crashed = true;
          s = await openSvc(repo);
        }
      }
    }
    const journal = s.events().map((e) => canonicalize({ type: e.type, data: { ...e.data, env_hash: null } }));
    const files = readFileSync(join(repo, "notes/PUBLISHED"), "utf8");
    rmSync(repo, { recursive: true, force: true });
    return { responses, journal, files, crashed };
  }
  const ref = await drive();
  assert.equal((ref.responses.at(-1) as { state: string }).state, "succeeded");
  for (let n = 1; n <= ref.journal.length; n++) {
    const r = await drive(n);
    assert.ok(r.crashed || n === ref.journal.length, `crash at append ${n} happened`);
    assert.deepEqual(r.responses, ref.responses, `responses after a crash at append ${n}`);
    assert.deepEqual(r.journal, ref.journal, `journal after a crash at append ${n}`);
    assert.equal(r.files, ref.files);
  }
});

test("resources are live objects passed on every open, never persisted", async () => {
  const counter = defineHarness<{ n: number }, { seen?: number }, Record<string, never>>({
    name: "counter",
    version: "1",
    case: () => ({}),
    state: () => ({}),
    start: "count",
    phases: {
      count: {
        kind: "code",
        run(s) {
          s.case.set("seen", s.resource<{ base: number }>("store").base + s.input.n);
          return DONE;
        },
      },
    },
  });
  const repo = tmp();
  const s = await HarnessSession.open(counter, { repo, input: { n: 2 }, resources: { store: { base: 40 } } });
  assert.equal(s.status().state, "succeeded");
  assert.equal(s.status().case.seen, 42);
  assert.doesNotMatch(readFileSync(join(s.runDir, "session.json"), "utf8"), /base/);
  await assert.rejects(HarnessSession.open(counter, { repo, input: { n: 3 } }), /resource "store" was not passed/);
  rmSync(repo, { recursive: true, force: true });
});

test("defineHarness checks the phase graph", () => {
  const base = { name: "x", version: "1", case: () => ({}), state: () => ({}) };
  assert.throws(() => defineHarness({ ...base, start: "nope", phases: { a: { kind: "code", run: () => DONE } } }), /start phase nope/);
  assert.throws(() => defineHarness({ ...base, start: "a", phases: { a: { instructions: "", submit: { name: "", description: "", schema: { properties: {} } }, budgets: { maxSteps: 1 }, next: () => DONE } } }), /needs a submit tool/);
  assert.throws(() => defineHarness({ ...base, start: "done", phases: { done: { kind: "code", run: () => DONE } } }), /reserved/);
});

test("validatePayload: the schema subset submit schemas use", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: { kind: { enum: ["a", "b"] }, n: { type: "integer", minimum: 0 }, xs: { type: "array", items: { type: "object", properties: { p: { type: "string" } }, required: ["p"] } } },
    required: ["kind"],
  };
  assert.equal(validatePayload(schema, { kind: "a", n: 2, xs: [{ p: "x" }] }), null);
  assert.equal(validatePayload(schema, { n: 1 }), "payload.kind is required");
  assert.equal(validatePayload(schema, { kind: "c" }), 'payload.kind must be one of "a", "b"');
  assert.equal(validatePayload(schema, { kind: "a", n: 1.5 }), "payload.n must be integer, got number");
  assert.equal(validatePayload(schema, { kind: "a", n: -1 }), "payload.n must be >= 0");
  assert.equal(validatePayload(schema, { kind: "a", xs: [{}] }), "payload.xs[0].p is required");
  assert.equal(validatePayload(schema, []), "payload must be object, got array");
});

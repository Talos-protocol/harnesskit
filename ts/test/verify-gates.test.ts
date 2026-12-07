import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness, DONE, HarnessSession, snapshotWorkspace, type SessionContext } from "../src/kernel/index.ts";
import { LocalSandbox, type Sandbox } from "../src/sandbox/sandbox.ts";
import { checkSoft, gates, tap, type QueryRecord } from "../src/verify/index.ts";

/* Shared gates (doc 16 §3.8): kernel Gate values with stable dotted ids. */

function fake(sb: Sandbox | null, attempt = 1) {
  const steps: { name: string; input: unknown; effect: string }[] = [];
  const verdicts: unknown[][] = [];
  const s = {
    sandbox: sb,
    redact: (x: string) => x.replace(/hunter2/g, "[REDACTED]"),
    state: {},
    input: {},
    attempt,
    async step(name: string, input: unknown, fn: (key: string) => Promise<unknown>, opts: { effect: string }) {
      steps.push({ name, input, effect: opts.effect });
      return fn("key");
    },
    verdict: (...a: unknown[]) => verdicts.push(a),
  } as unknown as SessionContext;
  return { s, steps, verdicts };
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-verify-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "src/a.js"), "export const a = 1;\n");
  writeFileSync(join(dir, "test/a.test.js"), "// a\n");
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  return dir;
}

test("gates.testsPass: exit 0 passes; anything else fails with the output as feedback", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  const g = gates.testsPass({ cmd: "echo all good" });
  assert.equal(g.id, "tests.pass");
  const ok = fake(sb, 2);
  assert.deepEqual(await g.check(ok.s, {}), { pass: true, evidence: { exit_code: 0 } });
  assert.deepEqual(ok.steps, [{ name: "gate.tests", input: { command: "echo all good", attempt: 2 }, effect: "sandbox" }]);
  const bad = await gates.testsPass({ cmd: "echo 'password hunter2 failed' && exit 3" }).check(fake(sb).s, {});
  assert.equal(bad.pass, false);
  assert.deepEqual(bad.evidence, { exit_code: 3 });
  assert.match(bad.pass ? "" : bad.feedback, /exit 3[\s\S]*password \[REDACTED\] failed/);
  // The command may come from the payload or state; null skips; cwd runs it in a subdirectory.
  const fromPayload = gates.testsPass<{ cmd: string | null }>({ cmd: (_s, p) => p.cmd, cwd: "src" });
  assert.deepEqual(await fromPayload.check(fake(sb).s, { cmd: null }), { pass: true, evidence: { skipped: true } });
  assert.equal((await fromPayload.check(fake(sb).s, { cmd: "test -f a.js" })).pass, true, "ran inside src/");
  rmSync(dir, { recursive: true, force: true });
});

test("gates.reproRed: the repro must fail every run with the expected signature", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  const g = gates.reproRed<{ command: string; sig: string }>({ command: (_s, p) => p.command, signature: (_s, p) => p.sig, runs: 3 });
  assert.equal(g.id, "repro.red");
  const red = fake(sb);
  const r = await g.check(red.s, { command: "echo 'TypeError: boom' >&2; exit 1", sig: "TypeError: boom" });
  assert.deepEqual(r, { pass: true, evidence: { exit_codes: [1, 1, 1], signature_found: true } });
  assert.deepEqual(red.steps, [{ name: "gate.repro", input: { command: "echo 'TypeError: boom' >&2; exit 1" }, effect: "sandbox" }]);
  const green = await g.check(fake(sb).s, { command: "true", sig: "x" });
  assert.equal(green.pass, false);
  assert.match(green.pass ? "" : green.feedback, /must fail on every run/);
  const wrong = await g.check(fake(sb).s, { command: "echo other; exit 2", sig: "TypeError" });
  assert.deepEqual([wrong.pass, wrong.evidence], [false, { exit_codes: [2, 2, 2], signature_found: false }]);
  rmSync(dir, { recursive: true, force: true });
});

test("gates.diffScoped: every changed or new file must match the allowed globs, none the denied ones", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
  writeFileSync(join(dir, "src/new.js"), "x\n");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs/x.md"), "x\n");
  mkdirSync(join(dir, ".harness/runs"), { recursive: true });
  writeFileSync(join(dir, ".harness/runs/j.jsonl"), "{}\n");
  const g = gates.diffScoped(["src/**"]);
  assert.equal(g.id, "diff.scoped");
  const r = await g.check(fake(sb).s, {});
  assert.equal(r.pass, false);
  assert.deepEqual(r.evidence, { files: ["docs/x.md", "src/a.js", "src/new.js"], violations: ["docs/x.md is outside the allowed paths"] });
  assert.equal((await gates.diffScoped(["src/**", "docs/**"]).check(fake(sb).s, {})).pass, true, ".harness/ is ignored");
  const denied = await gates.diffScoped(["**"], { deny: ["src/a.js"] }).check(fake(sb).s, {});
  assert.deepEqual(denied.evidence?.["violations"], ["src/a.js is on the do-not-modify list"]);
  rmSync(dir, { recursive: true, force: true });
});

test("gates.protectedUnchanged: the work tree against a snapshot, by glob; optionally restored", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  const base = (await snapshotWorkspace(sb, "t/base"))!;
  writeFileSync(join(dir, "test/a.test.js"), "process.exit(0)\n");
  writeFileSync(join(dir, "test/b.test.js"), "new\n");
  writeFileSync(join(dir, "src/a.js"), "changed\n");
  const g = gates.protectedUnchanged(["test/**"], { base: () => base });
  assert.equal(g.id, "protected.unchanged");
  const r = await g.check(fake(sb).s, {});
  assert.equal(r.pass, false);
  assert.deepEqual(r.evidence, { changed: [{ path: "test/a.test.js", status: "modified" }, { path: "test/b.test.js", status: "added" }] });
  assert.equal(readFileSync(join(dir, "test/a.test.js"), "utf8"), "process.exit(0)\n", "report only by default");
  const restoring = await gates.protectedUnchanged(["test/a.test.js", "test/b.test.js"], { base: () => base, restore: true }).check(fake(sb).s, {});
  assert.match(restoring.pass ? "" : restoring.feedback, /restored/);
  assert.equal(readFileSync(join(dir, "test/a.test.js"), "utf8"), "// a\n");
  assert.equal((await g.check(fake(sb).s, {})).pass, true);
  assert.deepEqual(await gates.protectedUnchanged(["test/**"], { base: () => null }).check(fake(sb).s, {}), { pass: true, evidence: { checked: false } });
  rmSync(dir, { recursive: true, force: true });
});

test("gates.pathsExist: every cited path (path, path:line, path#symbol) exists in the work tree", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  const g = gates.pathsExist<{ paths: string[] }>({ paths: (_s, p) => p.paths });
  assert.equal(g.id, "paths.exist");
  const ok = fake(sb);
  assert.deepEqual(await g.check(ok.s, { paths: ["src/a.js:1-3", "test/a.test.js#a", "src", "./src/a.js"] }), { pass: true, evidence: { checked: 4, missing: [] } });
  assert.deepEqual(ok.steps, [{ name: "gate.paths_exist", input: { paths: ["src/a.js", "test/a.test.js", "src", "src/a.js"] }, effect: "pure" }]);
  const bad = await g.check(fake(sb).s, { paths: ["src/a.js", "src/nope.js:4", "../etc/passwd", "/etc/passwd", ""] });
  assert.equal(bad.pass, false);
  assert.deepEqual(bad.evidence, { checked: 4, missing: ["src/nope.js", "../etc/passwd", "/etc/passwd"] });
  assert.match(bad.pass ? "" : bad.feedback, /do not exist in the work tree \(or are outside it\): src\/nope\.js/);
  const custom = await gates.pathsExist({ id: "x.paths", paths: () => ["gone.js"], advice: "Move planned files to requirements." }).check(fake(sb).s, {});
  assert.match(custom.pass ? "" : custom.feedback, /Move planned files to requirements\./);
  // allowNew: a missing path inside the work tree is one the change will create (reported as planned, not failed); outside still fails.
  const lenient = gates.pathsExist<{ paths: string[]; fresh: boolean }>({ paths: (_s, p) => p.paths, allowNew: (_s, p) => p.fresh });
  assert.deepEqual(await lenient.check(fake(sb).s, { paths: ["src/a.js", "src/new.js", "lib/new.js"], fresh: true }), { pass: true, evidence: { checked: 3, missing: [], planned: ["src/new.js", "lib/new.js"] } });
  const outside = await lenient.check(fake(sb).s, { paths: ["src/new.js", "../x.js", "/etc/passwd"], fresh: true });
  assert.deepEqual(outside.evidence, { checked: 3, missing: ["../x.js", "/etc/passwd"], planned: ["src/new.js"] });
  assert.equal((await lenient.check(fake(sb).s, { paths: ["src/new.js"], fresh: false })).pass, false, "allowNew is per payload");
  rmSync(dir, { recursive: true, force: true });
});

test("gates.treeUnchanged: nothing in the work tree differs from the reference snapshot (run state ignored)", async () => {
  const dir = repo();
  const sb = new LocalSandbox(dir);
  execSync("echo '.harness/' >> .git/info/exclude", { cwd: dir });
  writeFileSync(join(dir, "src/b.js"), "untracked before\n");
  const base = (await snapshotWorkspace(sb, "t/ro"))!;
  const g = gates.treeUnchanged({ base: () => base });
  assert.equal(g.id, "tree.unchanged");
  mkdirSync(join(dir, ".harnesskit/memory/proposals"), { recursive: true });
  writeFileSync(join(dir, ".harnesskit/memory/proposals/p.json"), "{}");
  mkdirSync(join(dir, ".harness"), { recursive: true });
  writeFileSync(join(dir, ".harness/x"), "run state");
  assert.deepEqual(await g.check(fake(sb).s, {}), { pass: true, evidence: { changed: [] } });
  writeFileSync(join(dir, "src/a.js"), "edited\n");
  writeFileSync(join(dir, "src/c.js"), "new\n");
  const r = await g.check(fake(sb).s, {});
  assert.equal(r.pass, false);
  assert.deepEqual(r.evidence, { changed: [{ path: "src/a.js", status: "modified" }, { path: "src/c.js", status: "added" }] });
  assert.match(r.pass ? "" : r.feedback, /src\/a\.js: modified[\s\S]*git checkout/);
  assert.deepEqual(await gates.treeUnchanged({ base: () => null }).check(fake(sb).s, {}), { pass: true, evidence: { checked: false } });
  rmSync(dir, { recursive: true, force: true });
});

const LOG = new Map<string, QueryRecord>([["q:1", { query_id: "q:1", query: { tool: "obs_metrics_query", metric: "export.error_rate" }, result: { current_mean: 0.098, baseline_mean: 0.0125 } }]]);

test("gates.groundedNumbers: every number traces to a recorded query", async () => {
  type P = { metrics: { name: string; value: number; unit: string; query_id: string; field: string }[] };
  const g = gates.groundedNumbers<P>({ metrics: (_s, p) => p.metrics, log: () => LOG });
  assert.equal(g.id, "grounding.numbers");
  const good = { metrics: [{ name: "export.error_rate.current_mean", value: 0.1, unit: "ratio", query_id: "q:1", field: "/current_mean" }] };
  assert.deepEqual(await g.check(fake(null).s, good), { pass: true, evidence: { failures: [] } });
  const bad = await g.check(fake(null).s, { metrics: [{ ...good.metrics[0]!, value: 0.0125 }] });
  assert.equal(bad.pass, false);
  assert.match(String((bad.evidence?.["failures"] as string[])[0]), /current_mean of q:1 is 0\.098/);
  assert.match(bad.pass ? "" : bad.feedback, /^Grounding check failed\./);
});

const SOURCES = {
  async fetch(url: string) {
    return url === "https://a.example" ? { url, text: "RFC 9114 was published in June 2022 as a Proposed Standard.", type: "primary" as const } : null;
  },
};

test("gates.quoteCheck: quotes must appear verbatim in the cited source and be about the claim", async () => {
  type P = { findings: { text: string; evidence: { url: string; quote: string }[] }[] };
  const g = gates.quoteCheck<P>({ sources: () => SOURCES, findings: (_s, p) => p.findings });
  assert.equal(g.id, "research.quotes");
  const run = fake(null);
  const ok = await g.check(run.s, { findings: [{ text: "RFC 9114 was published in June 2022.", evidence: [{ url: "https://a.example", quote: "RFC 9114 was published in June 2022" }] }] });
  assert.deepEqual(ok, { pass: true, evidence: { problems: [] } });
  assert.deepEqual(run.steps.map((x) => [x.name, x.effect]), [["gate.quotes", "pure"]]);
  const bad = await g.check(fake(null).s, {
    findings: [
      { text: "HTTP/3 is 900% faster.", evidence: [{ url: "https://a.example", quote: "900% faster" }] },
      { text: "x", evidence: [{ url: "https://nowhere.example", quote: "y" }] },
    ],
  });
  assert.deepEqual(bad.evidence, { problems: ["finding 1: quote not found verbatim in https://a.example", "finding 2: source not found: https://nowhere.example"] });
});

test("gates.citationsResolve: markers name known claims; factual paragraphs carry one", async () => {
  const g = gates.citationsResolve<{ report: string }>({ report: (_s, p) => p.report, claims: () => ["c1", "c2"] });
  assert.equal(g.id, "research.citations");
  assert.deepEqual(await g.check(fake(null).s, { report: "Published in 2022 [c1]." }), { pass: true, evidence: { problems: [] } });
  const bad = await g.check(fake(null).s, { report: "Published in 2022 [c9]." });
  assert.deepEqual(bad.evidence, { problems: ["unknown claim marker [c9]"] });
  assert.match(bad.pass ? "" : bad.feedback, /^Citation check failed:\n- unknown claim marker \[c9\]/);
});

test("tap and checkSoft: observe a gate's result; record a soft gate's verdict yourself", async () => {
  const seen: unknown[] = [];
  const g = tap(gates.citationsResolve<{ report: string }>({ report: (_s, p) => p.report, claims: () => ["c1"] }), (_s, r, p) => seen.push([r.pass, p.report]));
  assert.equal(g.id, "research.citations");
  await g.check(fake(null).s, { report: "x [c1]" });
  assert.deepEqual(seen, [[true, "x [c1]"]]);
  const run = fake(null);
  const r = await checkSoft(run.s, g, { report: "2022 [c7]" }, "write");
  assert.equal(r.pass, false);
  assert.deepEqual(run.verdicts, [["research.citations", false, { problems: ["unknown claim marker [c7]"] }, "write"]]);
});

test("gates in a session: verdicts are journaled under their ids, failures are feedback", async () => {
  const dir = repo();
  type P = { command: string };
  const h = defineHarness<{ x: number }, Record<string, unknown>, Record<string, unknown>>({
    name: "verify-toy",
    version: "1",
    case: () => ({}),
    state: () => ({}),
    start: "work",
    phases: {
      work: {
        instructions: "Make the tests pass.",
        brief: () => "Go.",
        submit: { name: "submit_work", description: "Done.", schema: { properties: { command: { type: "string" } }, required: ["command"] } },
        gates: [gates.testsPass<P>({ cmd: (_s, p) => p.command }), gates.diffScoped(["src/**"])],
        budgets: { maxSteps: 3, maxAttempts: 3 },
        next: () => DONE,
      },
    },
  });
  const s = await HarnessSession.open(h, { repo: dir, input: { x: 1 } });
  const first = await s.submit({ command: "exit 1" }, { requestId: "r1" });
  assert.equal(first.status, "feedback");
  writeFileSync(join(dir, "README.md"), "out of scope\n");
  assert.equal((await s.submit({ command: "true" }, { requestId: "r2" })).status, "feedback");
  rmSync(join(dir, "README.md"));
  assert.equal((await s.submit({ command: "true" }, { requestId: "r3" })).status, "accepted");
  assert.deepEqual(s.status().gates.map((g) => [g.gate, g.pass]), [["tests.pass", false], ["tests.pass", true], ["diff.scoped", false], ["tests.pass", true], ["diff.scoped", true]]);
  rmSync(dir, { recursive: true, force: true });
});

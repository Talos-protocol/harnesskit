import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness, DONE, HarnessSession } from "../src/kernel/index.ts";
import { phases, type BootstrapResult } from "../src/kernel/library/index.ts";

/* phases.bootstrap(): the coding recipe's bootstrap, reusable as a setup hook or as a code phase. */

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-boot-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "src/a.js"), "export const a = 1;\n");
  writeFileSync(join(dir, "test/a.test.js"), 'import { test } from "node:test";\ntest("a", () => {});\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  return dir;
}

type Case = { commands?: unknown; baseline?: unknown };
type State = { boot?: BootstrapResult };

const work = {
  instructions: "Work.",
  brief: (s: { state: State }) => `test: ${s.state.boot?.commands.test}; map has src/a.js: ${s.state.boot?.map.includes("src/a.js")}`,
  submit: { name: "submit_work", description: "Done.", schema: { properties: { ok: { type: "boolean" } }, required: ["ok"] } },
  budgets: { maxSteps: 2 },
  next: () => DONE,
};

const activities = (s: HarnessSession) => s.events().filter((e) => e.type === "activity.started").map((e) => e.data["name"]);

test("phases.bootstrap as setup: commands, baseline, repo map, test files, .harness excluded; recorded in the case file", async () => {
  const dir = repo();
  const boot = phases.bootstrap<{ t: string }, Case, State>({ into: (s, r) => (s.state.boot = r) });
  const h = defineHarness<{ t: string }, Case, State>({ name: "boot-setup", version: "1", case: () => ({}), state: () => ({}), setup: boot.setup, start: "work", phases: { work } });
  const s = await HarnessSession.open(h, { repo: dir, input: { t: "x" } });
  assert.deepEqual(activities(s), ["bootstrap.commands", "bootstrap.baseline", "bootstrap.repo_map", "bootstrap.test_files", "bootstrap.exclude_harness_dir"]);
  const st = s.status();
  assert.deepEqual(st.case.commands, { test: "npm test", lint: null });
  assert.equal((st.case.baseline as { exit_code: number }).exit_code, 0);
  assert.equal(s.currentPhase()?.brief, "test: npm test; map has src/a.js: true");
  assert.match(readFileSync(join(dir, ".git/info/exclude"), "utf8"), /^\.harness\/$/m);
  rmSync(dir, { recursive: true, force: true });
});

test("phases.bootstrap as a code phase, with overrides and parts switched off", async () => {
  const dir = repo();
  let seen: BootstrapResult | undefined;
  const h = defineHarness<{ t: string }, Case, State>({
    name: "boot-phase",
    version: "1",
    case: () => ({}),
    state: () => ({}),
    start: "bootstrap",
    phases: {
      bootstrap: phases.bootstrap<{ t: string }, Case, State>({
        commands: () => ({ test: "node --test test/a.test.js" }),
        baseline: false,
        record: false,
        into: (s, r) => {
          s.state.boot = r;
          seen = r;
        },
        next: "work",
      }),
      work,
    },
  });
  const s = await HarnessSession.open(h, { repo: dir, input: { t: "y" } });
  assert.deepEqual(activities(s), ["bootstrap.commands", "bootstrap.repo_map", "bootstrap.test_files", "bootstrap.exclude_harness_dir"]);
  assert.deepEqual(seen?.testFiles, ["test/a.test.js"]);
  assert.deepEqual(seen?.baseline, { exit_code: 0, output: "(baseline not run)" });
  assert.equal(s.status().case.commands, undefined, "record: false");
  assert.equal(s.currentPhase()?.id, "work");
  assert.equal(s.currentPhase()?.brief, "test: node --test test/a.test.js; map has src/a.js: true");
  // Resume: everything replays, nothing is appended.
  const n = s.events().length;
  const again = await HarnessSession.open(h, { repo: dir, runId: s.runId });
  assert.equal(again.events().length, n);
  assert.equal(again.currentPhase()?.brief, s.currentPhase()?.brief);
  rmSync(dir, { recursive: true, force: true });
});

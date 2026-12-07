import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { lintCommand } from "../src/skills/index.ts";

const FIX = join(import.meta.dirname, "fixtures", "skills");
const tmp = mkdtempSync(join(tmpdir(), "hk-skills-cli-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("lintCommand: a clean pack exits 0 with a one-line summary", () => {
  const r = lintCommand(join(FIX, "good"), { cwd: FIX });
  assert.equal(r.exitCode, 0);
  assert.equal(r.report, "4 skills checked: 0 errors, 0 warnings\n");
  assert.deepEqual(r.issues, []);
});

test("lintCommand: errors exit 1; lines are file:line severity rule message, sorted, paths relative to cwd", () => {
  const r = lintCommand(join(FIX, "bad"), { cwd: FIX });
  assert.equal(r.exitCode, 1);
  const lines = r.report.trimEnd().split("\n");
  assert.match(lines.at(-1)!, /^30 skills checked: \d+ errors, \d+ warnings$/);
  assert.ok(lines.some((l) => /^bad\/demo\/step-completion\/SKILL\.md:20  error  step-completion  step "Run the check with .*" has no "Done when:" line/.test(l)), r.report);
  assert.ok(lines.some((l) => l.startsWith("bad/demo/evals-missing/evals/cases.jsonl  error  evals-missing  ")), "issues without a line print the file alone");
  const keys = lines.slice(0, -1).map((l) => {
    const m = /^(\S+?)(?::(\d+))?  /.exec(l)!;
    return { file: m[1]!, line: Number(m[2] ?? 0) };
  });
  const sorted = [...keys].sort((a, b) => a.file.localeCompare(b.file, "en", { numeric: true }) || a.line - b.line);
  assert.deepEqual(keys, sorted, "sorted by file, then line");
});

test("lintCommand: pack-level problems are reported", () => {
  const r = lintCommand(join(FIX, "pack"), { cwd: FIX });
  assert.equal(r.exitCode, 1);
  assert.match(r.report, /^pack\/alpha\/broken-yaml\/SKILL\.md:3  error  frontmatter-parse  /m);
  assert.match(r.report, /pack-duplicate-name/);
  assert.match(r.report, /pack-description-overlap/);
});

test("lintCommand: warnings alone exit 0, or 1 with strict", () => {
  const dir = join(tmp, "warn");
  cpSync(join(FIX, "good"), dir, { recursive: true });
  cpSync(join(FIX, "bad/demo/reference-orphan/references"), join(dir, "triage/triage-fix/references"), { recursive: true });
  const loose = lintCommand(dir, { cwd: tmp });
  assert.equal(loose.exitCode, 0, loose.report);
  assert.match(loose.report, /warn  reference-orphan/);
  assert.match(loose.report, /4 skills checked: 0 errors, 2 warnings/);
  assert.equal(lintCommand(dir, { cwd: tmp, strict: true }).exitCode, 1);
});

test("lintCommand: json output carries the issues", () => {
  const r = lintCommand(join(FIX, "bad"), { cwd: FIX, format: "json" });
  const parsed = JSON.parse(r.report);
  assert.equal(parsed.skills, 30);
  assert.equal(parsed.issues.length, r.issues.length);
  assert.equal(parsed.issues[0].file.startsWith("bad/"), true);
});

test("lintCommand: a missing directory exits 2", () => {
  const r = lintCommand(join(FIX, "nope"), { cwd: FIX });
  assert.equal(r.exitCode, 2);
  assert.match(r.report, /not a directory/);
});

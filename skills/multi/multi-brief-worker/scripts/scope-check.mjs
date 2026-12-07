#!/usr/bin/env node
// Re-derive a worker's result from git, never from its report: files changed since
// the base commit, which fall outside its area or inside do_not_modify, and the
// acceptance command's exit code in its worktree.
// Usage: node scope-check.mjs <worktree> <base-ref> '<area globs, comma-separated>' '<do-not-modify globs>' '<acceptance command>'
// Exit 0 when in scope and accepted; otherwise prints violations and exits 1.
import { spawnSync } from "node:child_process";

const [wt, base, area = "", deny = "", acceptance = ""] = process.argv.slice(2);
if (!wt || !base) {
  console.error("usage: scope-check.mjs <worktree> <base-ref> '<area,...>' '<do-not-modify,...>' '<acceptance command>'");
  process.exit(2);
}
// `*` and `?` stay within a segment; `**` spans segments.
const re = (g) => new RegExp(`^${g.replace(/^\.\//, "").replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, "(?:.*/)?.*")}$`);
const list = (s) => s.split(",").map((x) => x.trim()).filter(Boolean).map(re);
const areas = list(area);
const denies = list(deny);
const diff = spawnSync("git", ["-C", wt, "diff", "--name-only", `${base}..HEAD`], { encoding: "utf8" });
if (diff.status !== 0) {
  console.log(`git diff failed: ${diff.stderr.trim()}`);
  process.exit(1);
}
const files = diff.stdout.split("\n").filter(Boolean);
const violations = [
  ...files.filter((f) => !areas.some((r) => r.test(f))).map((f) => `${f} is outside the task area`),
  ...files.filter((f) => denies.some((r) => r.test(f))).map((f) => `${f} is on the do-not-modify list`),
];
console.log(`changed: ${files.length} file(s)${files.length ? `: ${files.slice(0, 10).join(", ")}${files.length > 10 ? ", ..." : ""}` : ""}`);
for (const v of violations) console.log(`VIOLATION ${v}`);
let exit = 0;
if (acceptance) {
  exit = spawnSync("sh", ["-c", acceptance], { cwd: wt, stdio: "ignore" }).status ?? 1;
  console.log(`acceptance exit ${exit}`);
}
process.exit(violations.length || exit !== 0 || files.length === 0 ? 1 : 0);

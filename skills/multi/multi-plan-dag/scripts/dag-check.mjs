#!/usr/bin/env node
// Check a multi-agent task DAG before submitting it: the rules the server's DAG
// validator applies (ids, fields, references, cycles, disjoint areas for tasks with
// no dependency path), plus --red: each acceptance command must FAIL on today's tree.
// Usage: node dag-check.mjs <dag.json> [--red]
//   dag.json: {"tasks":[...], "global_acceptance":"...", "assumptions":[...]}
// Exit 0 when clean; one problem per line and exit 1 otherwise.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error("usage: dag-check.mjs <dag.json> [--red]");
  process.exit(2);
}
const { tasks = [], global_acceptance } = JSON.parse(readFileSync(file, "utf8"));
const p = [];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ids = new Set();
for (const t of tasks) {
  const n = `task ${t.id ?? "?"}`;
  if (!ID.test(t.id ?? "")) p.push(`${n}: id must be 1-64 letters, digits, - or _`);
  if (ids.has(t.id)) p.push(`duplicate id ${t.id}`);
  ids.add(t.id);
  if (!t.objective?.trim()) p.push(`${n}: no objective`);
  if (!t.acceptance_command?.trim()) p.push(`${n}: no acceptance_command`);
  if (!Array.isArray(t.depends_on)) p.push(`${n}: depends_on must be an array`);
  if (!Array.isArray(t.area) || t.area.length === 0) p.push(`${n}: area must list the globs it may change`);
  for (const g of t.area ?? []) if (g.startsWith("/") || g.split("/").includes("..")) p.push(`${n}: area ${g} must be relative, inside the repo`);
  if (!Array.isArray(t.do_not_modify)) p.push(`${n}: do_not_modify must be an array`);
  if (typeof t.mechanical !== "boolean") p.push(`${n}: mechanical must be true or false`);
}
if (!global_acceptance?.trim()) p.push("no global_acceptance command");
for (const t of tasks) for (const d of t.depends_on ?? []) if (!ids.has(d)) p.push(`task ${t.id} depends on unknown task ${d}`);
const byId = new Map(tasks.map((t) => [t.id, t]));
const anc = (id, seen = new Set()) => {
  for (const d of byId.get(id)?.depends_on ?? []) if (!seen.has(d)) { seen.add(d); anc(d, seen); }
  return seen;
};
for (const t of tasks) if (anc(t.id).has(t.id)) p.push(`dependency cycle through ${t.id}`);
// Conservative overlap: compare the literal prefix before the first wildcard.
const stem = (g) => g.replace(/^\.\//, "").split(/[*?[]/)[0];
const overlap = (a, b) => { const x = stem(a), y = stem(b); return x.startsWith(y) || y.startsWith(x); };
for (let i = 0; i < tasks.length; i++)
  for (let j = i + 1; j < tasks.length; j++) {
    const a = tasks[i], b = tasks[j];
    if (anc(a.id).has(b.id) || anc(b.id).has(a.id)) continue;
    const hits = (a.area ?? []).flatMap((ga) => (b.area ?? []).filter((gb) => overlap(ga, gb)).map((gb) => `${ga} vs ${gb}`));
    if (hits.length) p.push(`ownership: ${a.id} and ${b.id} have no dependency path but their areas may overlap (${hits.join(", ")})`);
  }
if (flag === "--red" && !p.length)
  for (const t of tasks) {
    const r = spawnSync("sh", ["-c", t.acceptance_command], { encoding: "utf8", timeout: 120_000 });
    console.log(`task ${t.id}: acceptance exit ${r.status}`);
    if (r.status === 0) p.push(`task ${t.id}: acceptance_command already passes on today's tree, so it cannot tell done from not done`);
  }
for (const x of p) console.log(x);
if (!p.length) console.log(`dag ok: ${tasks.length} task(s)`);
process.exit(p.length ? 1 : 0);

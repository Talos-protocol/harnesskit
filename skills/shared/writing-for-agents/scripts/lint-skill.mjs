#!/usr/bin/env node
// Lint one skill directory against the HarnessKit skill format (doc 16 §3.1).
// Usage: node lint-skill.mjs <skill-dir>   Exit 0 when clean, 1 with one problem per line.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: lint-skill.mjs <skill-dir>");
  process.exit(2);
}
const problems = [];
const text = readFileSync(join(dir, "SKILL.md"), "utf8");
const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
if (!m) {
  console.log("no frontmatter");
  process.exit(1);
}
const [, fm, body] = m;
const field = (re) => (re.exec(fm) || [])[1];
const name = field(/^name:\s*(\S+)/m);
if (name !== basename(dir)) problems.push(`name ${name} does not equal the directory ${basename(dir)}`);
const desc = /^description:\s*>-?\n((?:[ \t]+.*\n?)+)/m.exec(fm);
const description = desc ? desc[1].split("\n").map((l) => l.trim()).filter(Boolean).join(" ") : field(/^description:\s*(.+)$/m) || "";
if (!description) problems.push("no description");
if (description.length > 1024) problems.push(`description is ${description.length} chars (max 1024)`);
if (!/^metadata:\s*\n\s+harnesskit:/m.test(fm)) problems.push("no metadata.harnesskit block");
for (const k of ["harness", "gates", "guards", "tools"]) if (!new RegExp(`^\\s+${k}:`, "m").test(fm)) problems.push(`metadata.harnesskit.${k} missing`);

const lines = body.replace(/\n+$/, "").split("\n");
if (lines.length > 150) problems.push(`body is ${lines.length} lines (max 150)`);
const heads = lines.map((l, i) => [i, /^(#{2,4})\s+(\d+)\.\s+(.+)$/.exec(l)]).filter(([, h]) => h);
heads.forEach(([i, h], k) => {
  if (Number(h[2]) !== k + 1) problems.push(`step "${h[3]}" is numbered ${h[2]}, expected ${k + 1}`);
  let j = i + 1;
  let done = false;
  for (; j < lines.length && !(/^#{1,6}\s/.test(lines[j]) && lines[j].match(/^#+/)[0].length <= h[1].length); j++) if (/^Done when:\s*\S/.test(lines[j])) done = true;
  if (!done) problems.push(`step ${h[2]} "${h[3]}" has no "Done when:" line`);
});
if (heads.length < 2) problems.push("fewer than two numbered steps");
if (!lines.includes("## If a step fails")) problems.push('no "## If a step fails" recovery table');
for (const l of lines.filter((x) => x.startsWith("|"))) {
  const last = l.split("|").map((c) => c.trim()).filter(Boolean).pop() || "";
  if (/^(try again|retry|re-?run)\.?$/i.test(last)) problems.push(`recovery "${last}" is not a recovery`);
}
const refs = new Set([...body.matchAll(/references\/([\w.-]+\.md)/g)].map((x) => x[1]));
for (const r of refs) if (!existsSync(join(dir, "references", r))) problems.push(`references/${r} does not exist`);
if (existsSync(join(dir, "references"))) for (const f of readdirSync(join(dir, "references"))) if (!refs.has(f)) problems.push(`references/${f} is not pointed at`);

const cases = existsSync(join(dir, "evals/cases.jsonl")) ? readFileSync(join(dir, "evals/cases.jsonl"), "utf8").split("\n").filter((l) => l.trim()) : [];
const kinds = new Set();
cases.forEach((l, i) => {
  try {
    const c = JSON.parse(l);
    kinds.add(c.kind);
    if (!c.id || !c.prompt || !c.expect || !Object.keys(c.expect).length) problems.push(`case line ${i + 1} lacks id, prompt or expect`);
  } catch {
    problems.push(`case line ${i + 1} is not JSON`);
  }
});
if (cases.length < 5) problems.push(`${cases.length} eval cases (min 5)`);
for (const k of ["golden", "real", "judged"]) if (!kinds.has(k)) problems.push(`no ${k} eval case`);
try {
  const a = JSON.parse(readFileSync(join(dir, "evals/ablation.json"), "utf8"));
  const titles = heads.map(([, h]) => h[3]);
  if (JSON.stringify(a.sections) !== JSON.stringify(titles)) problems.push("ablation.json sections differ from the step headings");
} catch {
  problems.push("evals/ablation.json missing or not JSON");
}
for (const p of problems) console.log(p);
process.exit(problems.length ? 1 : 0);

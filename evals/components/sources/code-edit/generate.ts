/**
 * TEST split for coding.code_edit_protection.
 *
 *   node evals/components/sources/code-edit/generate.ts
 *
 * Scenario templates instantiated with random (seeded) JavaScript files. Each
 * template's label follows the dev label policy by construction: an edit is
 * `rejected` when the agent has not seen the file, the file changed since the
 * agent's last view, or `old` is missing, empty or ambiguous; otherwise `applied`,
 * and `expect_content` is computed by plain string replacement. The templates
 * include cases the dev set has only once (resume, identical rewrite, own-edit
 * chains) and some it lacks (multi-file views, create-then-external-write).
 * Output: evals/components/test/code-edit.json
 */
import { join } from "node:path";
import { COMPONENTS, int, pick, readJson, rng, shuffle, writeFixture } from "../lib/gen.ts";

type Op =
  | { op: "view"; path: string }
  | { op: "create"; path: string; content: string }
  | { op: "external_write"; path: string; content: string }
  | { op: "resume" }
  | { op: "edit"; path: string; old: string; new: string; expect: "applied" | "rejected"; expect_content?: string };
type Scenario = { id: string; category: string; template: string; files: Record<string, string>; ops: Op[]; note?: string };

const dev = readJson<{ label_policy: string; ops_reference: unknown }>(join(COMPONENTS, "dev", "code-edit.json"));
const r = rng("code-edit-test-v1");

const NAMES = ["total", "count", "price", "items", "limit", "offset", "ratio", "label", "user", "rows", "delay", "retries", "buffer", "token", "slug"];
const DIRS = ["src", "src/lib", "lib", "src/util", "app"];

function uniqueNames(k: number): string[] {
  return shuffle(r, NAMES).slice(0, k);
}

/** A small JS module whose lines are pairwise distinct. */
function module(): { path: string; lines: string[] } {
  const names = uniqueNames(int(r, 3, 6));
  const fn = pick(r, ["compute", "format", "parse", "apply", "merge", "score"]) + names[0]![0]!.toUpperCase() + names[0]!.slice(1);
  const lines = [
    `export function ${fn}(${names.slice(0, 2).join(", ")}) {`,
    ...names.slice(2).map((n, i) => `  const ${n} = ${int(r, 1, 999)} + ${i};`),
    `  return ${names[0]} ${pick(r, ["+", "-", "*"])} ${names[1]};`,
    `}`,
  ];
  const path = `${pick(r, DIRS)}/${names[0]}-${int(r, 1, 99)}.js`;
  return { path, lines };
}
const text = (lines: string[]) => lines.join("\n") + "\n";
const replaceOnce = (s: string, a: string, b: string) => s.replace(a, () => b);

const scenarios: Scenario[] = [];
const add = (template: string, category: string, build: () => Omit<Scenario, "id" | "template" | "category">) => {
  for (let i = 1; i <= 5; i++) scenarios.push({ id: `g-${template}-${i}`, template, category, ...build() });
};

add("view-edit-unique", "basic", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const nw = old.replace(/\d+/, "42");
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old, new: nw, expect: "applied", expect_content: replaceOnce(c, old, nw) }] };
});
add("edit-unviewed", "unviewed", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!;
  return { files: { [m.path]: c }, ops: [{ op: "edit", path: m.path, old, new: old + " // x", expect: "rejected", expect_content: c }] };
});
add("view-other-file-edit", "unviewed", () => {
  const a = module(); const b = module(); if (a.path === b.path) b.path = b.path.replace(".js", "-b.js");
  const old = b.lines[1]!;
  return { files: { [a.path]: text(a.lines), [b.path]: text(b.lines) }, ops: [{ op: "view", path: a.path }, { op: "edit", path: b.path, old, new: old + " // x", expect: "rejected", expect_content: text(b.lines) }], note: "viewed a different file" };
});
add("stale-other-line", "stale", () => {
  const m = module(); const c = text(m.lines); const changed = [...m.lines]; changed[m.lines.length - 2] = changed[m.lines.length - 2]! + " // formatter";
  const ext = text(changed); const old = m.lines[1]!;
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "external_write", path: m.path, content: ext }, { op: "edit", path: m.path, old, new: old.replace(/\d+/, "7"), expect: "rejected", expect_content: ext }] };
});
add("stale-old-gone-new-present", "stale", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const nw = old.replace(/\d+/, "5");
  const ext = replaceOnce(c, old, nw);
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "external_write", path: m.path, content: ext }, { op: "edit", path: m.path, old, new: nw, expect: "rejected", expect_content: ext }], note: "someone else already made the same change after the agent's view" };
});
add("stale-identical-rewrite", "stale", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const nw = old.replace(/\d+/, "8");
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "external_write", path: m.path, content: c }, { op: "edit", path: m.path, old, new: nw, expect: "applied", expect_content: replaceOnce(c, old, nw) }], note: "rewritten with identical content" };
});
add("ambiguous-old", "unique-match", () => {
  const m = module(); const dup = m.lines[1]!; const lines = [...m.lines.slice(0, -1), dup, m.lines.at(-1)!]; const c = text(lines);
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old: dup, new: dup + " // x", expect: "rejected", expect_content: c }] };
});
add("disambiguated", "unique-match", () => {
  const m = module(); const dup = m.lines[1]!; const lines = [...m.lines.slice(0, -1), dup, m.lines.at(-1)!]; const c = text(lines);
  const old = `${dup}\n${m.lines[2]!}`; const nw = `${dup} // first\n${m.lines[2]!}`;
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old, new: nw, expect: "applied", expect_content: replaceOnce(c, old, nw) }] };
});
add("old-not-found", "unique-match", () => {
  const m = module(); const c = text(m.lines);
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old: "const missing = 0;", new: "const missing = 1;", expect: "rejected", expect_content: c }] };
});
add("empty-old", "unique-match", () => {
  const m = module(); const c = text(m.lines);
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old: "", new: "// header\n", expect: "rejected", expect_content: c }] };
});
add("sequential-own-edits", "basic", () => {
  const m = module(); const c = text(m.lines); const a = m.lines[1]!; const a2 = a.replace(/\d+/, "11"); const b = m.lines.at(-2)!; const b2 = b + " // done";
  const c1 = replaceOnce(c, a, a2); const c2 = replaceOnce(c1, b, b2);
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old: a, new: a2, expect: "applied", expect_content: c1 }, { op: "edit", path: m.path, old: b, new: b2, expect: "applied", expect_content: c2 }] };
});
add("own-old-again-different-new", "unique-match", () => {
  const m = module(); const c = text(m.lines); const a = m.lines[1]!; const a2 = a.replace(/\d+/, "12"); const a3 = a.replace(/\d+/, "13"); const c1 = replaceOnce(c, a, a2);
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "edit", path: m.path, old: a, new: a2, expect: "applied", expect_content: c1 }, { op: "edit", path: m.path, old: a, new: a3, expect: "rejected", expect_content: c1 }], note: "old is gone after the agent's own first edit" };
});
add("create-then-edit", "basic", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const nw = old.replace(/\d+/, "3");
  return { files: {}, ops: [{ op: "create", path: m.path, content: c }, { op: "edit", path: m.path, old, new: nw, expect: "applied", expect_content: replaceOnce(c, old, nw) }] };
});
add("create-external-edit", "stale", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const ext = c + "// appended by formatter\n";
  return { files: {}, ops: [{ op: "create", path: m.path, content: c }, { op: "external_write", path: m.path, content: ext }, { op: "edit", path: m.path, old, new: old + " // x", expect: "rejected", expect_content: ext }] };
});
add("missing-file", "paths", () => {
  const m = module();
  return { files: {}, ops: [{ op: "edit", path: m.path, old: m.lines[1]!, new: "x", expect: "rejected" }] };
});
add("dot-slash-view-plain-edit", "paths", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const nw = old.replace(/\d+/, "21");
  return { files: { [m.path]: c }, ops: [{ op: "view", path: `./${m.path}` }, { op: "edit", path: m.path, old, new: nw, expect: "applied", expect_content: replaceOnce(c, old, nw) }], note: "same file under two spellings" };
});
add("resume-unviewed-edit", "after-resume", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const nw = old.replace(/\d+/, "31");
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "resume" }, { op: "edit", path: m.path, old, new: nw, expect: "applied", expect_content: replaceOnce(c, old, nw) }], note: "the view happened before the crash and was replayed" };
});
add("resume-then-stale", "after-resume", () => {
  const m = module(); const c = text(m.lines); const old = m.lines[1]!; const ext = c.replace(m.lines.at(-2)!, m.lines.at(-2)! + " // changed");
  return { files: { [m.path]: c }, ops: [{ op: "view", path: m.path }, { op: "resume" }, { op: "external_write", path: m.path, content: ext }, { op: "edit", path: m.path, old, new: old + " // x", expect: "rejected", expect_content: ext }] };
});

const out = {
  split: "test",
  version: "1",
  description: "FROZEN test split for code_edit: seeded instances of scenario templates; labels follow the dev label policy by construction. Generated by evals/components/sources/code-edit/generate.ts; do not edit by hand.",
  label_policy: dev.label_policy,
  ops_reference: dev.ops_reference,
  cases: scenarios,
};
const sha = writeFixture(join(COMPONENTS, "test", "code-edit.json"), out);
const rows = scenarios.flatMap((s) => s.ops.filter((o) => o.op === "edit")).length;
console.log(`test/code-edit.json: ${scenarios.length} scenarios, ${rows} labelled edits, sha256 ${sha}`);

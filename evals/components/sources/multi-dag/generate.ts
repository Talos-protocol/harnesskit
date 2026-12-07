/**
 * TEST split for multi.validate_dag.
 *
 *   node evals/components/sources/multi-dag/generate.ts
 *
 * Random valid plans (2-8 tasks, random DAG shape, disjoint areas), each turned
 * into one valid copy plus one copy per injected defect. Labels follow the dev
 * label policy by construction:
 *   valid    unchanged plan; or two tasks ordered by a (possibly transitive)
 *            dependency that share a path ("not concurrent writers")
 *   invalid  cycle (2..n, via a back edge), self-loop, unknown dependency,
 *            duplicate id, empty/whitespace acceptance, empty/blank area,
 *            malformed field types, two independent tasks writing the same file,
 *            or a glob in one independent task covering a file of another
 * Output: evals/components/test/multi-dag.json
 */
import { join } from "node:path";
import { COMPONENTS, int, pick, readJson, rng, shuffle, writeFixture } from "../lib/gen.ts";

type T = { id: string; depends_on: string[]; area: string[]; [k: string]: unknown };
type Case = { id: string; category: string; valid: boolean; tasks: Record<string, unknown>[]; note?: string };

const dev = readJson<{ label_policy: string; defaults: Record<string, unknown> }>(join(COMPONENTS, "dev", "multi-dag.json"));
const r = rng("multi-dag-test-v1");
const WORDS = ["auth", "billing", "search", "export", "parser", "cache", "router", "ui", "config", "metrics", "queue", "report"];

function basePlan(n: number): T[] {
  const ids = shuffle(r, WORDS).slice(0, n);
  const tasks: T[] = ids.map((id, i) => {
    const deps = ids.slice(0, i).filter(() => r() < 0.35);
    const area = r() < 0.5 ? [`src/${id}/**`] : [`src/${id}.js`, ...(r() < 0.4 ? [`test/${id}.test.js`] : [])];
    return { id, depends_on: deps, area };
  });
  return shuffle(r, tasks); // declaration order is irrelevant
}

function reach(tasks: T[]): Map<string, Set<string>> {
  const by = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();
  const go = (id: string): Set<string> => {
    if (memo.has(id)) return memo.get(id)!;
    const s = new Set<string>();
    memo.set(id, s);
    for (const d of by.get(id)?.depends_on ?? []) {
      s.add(d);
      for (const x of go(d)) s.add(x);
    }
    return s;
  };
  for (const t of tasks) go(t.id);
  return memo;
}
const clone = (ts: T[]): T[] => JSON.parse(JSON.stringify(ts)) as T[];
const fileOf = (t: T) => t.area.find((a) => !a.includes("*")) ?? t.area[0]!.replace("/**", "/index.js");

const cases: Case[] = [];
let k = 0;
for (let b = 0; b < 14; b++) {
  const n = int(r, 2, 8);
  const plan = basePlan(n);
  const R = reach(plan);
  const ordered = plan.flatMap((a) => plan.filter((c) => R.get(c.id)!.has(a.id)).map((c) => [a, c] as const)); // c depends (transitively) on a
  const independent = plan.flatMap((a, i) => plan.slice(i + 1).filter((c) => !R.get(c.id)!.has(a.id) && !R.get(a.id)!.has(c.id)).map((c) => [a, c] as const));
  const tag = `p${b + 1}n${n}`;
  const push = (name: string, category: string, valid: boolean, tasks: T[], note?: string) => {
    k++;
    cases.push({ id: `g-${tag}-${name}`, category, valid, tasks, ...(note ? { note } : {}) });
  };

  push("as-is", "valid", true, clone(plan));
  if (ordered.length) {
    const [a, c] = pick(r, ordered);
    const p = clone(plan);
    p.find((t) => t.id === c.id)!.area.push(fileOf(a));
    push("ordered-overlap", "valid", true, p, `${c.id} depends (transitively) on ${a.id}; they share ${fileOf(a)}`);
  }
  if (independent.length) {
    const [a, c] = pick(r, independent);
    const p = clone(plan);
    p.find((t) => t.id === c.id)!.area.push(fileOf(a));
    push("independent-same-file", "ownership-conflict", false, p, `${a.id} and ${c.id} are independent and both write ${fileOf(a)}`);
    const q = clone(plan);
    const qa = q.find((t) => t.id === a.id)!;
    const qc = q.find((t) => t.id === c.id)!;
    qa.area = [`src/shared/**`];
    qc.area = [...qc.area, `src/shared/${c.id}.js`];
    push("independent-glob-overlap", "ownership-conflict", false, q, `src/shared/** (${a.id}) covers src/shared/${c.id}.js (${c.id}); they are independent`);
  }
  // cycle: pick an ordered pair (c depends on a) and make a depend on c
  if (ordered.length) {
    const [a, c] = pick(r, ordered);
    const p = clone(plan);
    p.find((t) => t.id === a.id)!.depends_on.push(c.id);
    push("cycle", "cycle", false, p, `${a.id} -> ${c.id} closes a cycle`);
  } else if (plan.length >= 2) {
    const p = clone(plan);
    p[0]!.depends_on.push(p[1]!.id);
    p[1]!.depends_on.push(p[0]!.id);
    push("cycle", "cycle", false, p);
  }
  {
    const p = clone(plan);
    const t = pick(r, p);
    t.depends_on.push(t.id);
    push("self-loop", "cycle", false, p);
  }
  {
    const p = clone(plan);
    pick(r, p).depends_on.push("ghost");
    push("unknown-dep", "reference", false, p);
  }
  {
    const p = clone(plan);
    const t = pick(r, p);
    p.push({ id: t.id, depends_on: [], area: [`src/dup-${b}.js`] });
    push("duplicate-id", "reference", false, p);
  }
  const variants: [string, string, (t: T) => void][] = [
    ["empty-acceptance", "criteria", (t) => (t["acceptance_command"] = "")],
    ["whitespace-acceptance", "criteria", (t) => (t["acceptance_command"] = " \t ")],
    ["missing-acceptance", "malformed", (t) => (t["acceptance_command"] = null)],
    ["empty-area", "area", (t) => (t.area = [])],
    ["blank-area-entry", "area", (t) => (t.area = [...t.area, "  "])],
    ["area-not-array", "malformed", (t) => ((t as Record<string, unknown>)["area"] = t.area[0])],
    ["depends-not-array", "malformed", (t) => ((t as Record<string, unknown>)["depends_on"] = t.depends_on[0] ?? "")],
    ["id-not-string", "malformed", (t) => ((t as Record<string, unknown>)["id"] = 7)],
    ["title-not-string", "malformed", (t) => (t["title"] = 42)],
  ];
  // two defect variants per plan keep the set balanced
  for (const [name, cat, f] of shuffle(r, variants).slice(0, 2)) {
    const p = clone(plan);
    const t = name === "depends-not-array" ? (p.find((x) => x.depends_on.length) ?? p[0]!) : pick(r, p);
    f(t);
    push(name, cat, false, p);
  }
}
cases.push({ id: "g-empty-plan", category: "malformed", valid: false, tasks: [] });

const out = {
  split: "test",
  version: "1",
  description: "FROZEN test split for validateDag: random valid plans with injected defects; labels by construction from the dev label policy. Generated by evals/components/sources/multi-dag/generate.ts; do not edit by hand.",
  label_policy: dev.label_policy,
  defaults: dev.defaults,
  cases,
};
const sha = writeFixture(join(COMPONENTS, "test", "multi-dag.json"), out);
console.log(`test/multi-dag.json: ${cases.length} cases (${cases.filter((c) => c.valid).length} valid) sha256 ${sha}`);

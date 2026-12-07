/**
 * TEST split for multi.ownership_globs.
 *
 *   node evals/components/sources/multi-globs/generate.ts
 *
 * Random globs over a small path vocabulary (`*`, `?`, `[..]`, `[!..]`, `**` as a
 * whole segment, optional leading `./`) paired with (a) instantiations of the glob,
 * (b) near misses of those (extension, extra/missing segment, case, sibling dir)
 * and (c) random paths. Labels come from INDEPENDENT reference matchers, not from
 * the harness:
 *   - Python's pathlib.PurePosixPath.full_match (3.13+), which allows dot files,
 *     as the dev label policy asks, and
 *   - Node's path.matchesGlob (minimatch semantics), for paths without dot segments
 *     (it does not match dot files by default).
 * A leading `./` on the glob or path is stripped before asking the oracles (the
 * policy says it is ignored). A pair is kept only if every applicable oracle
 * agrees; the number dropped for disagreement is recorded. Needs python3 >= 3.13.
 * Output: evals/components/test/multi-globs.json
 */
import { execFileSync } from "node:child_process";
import { matchesGlob } from "node:path";
import { join } from "node:path";
import { COMPONENTS, int, pick, readJson, rng, shuffle, writeFixture } from "../lib/gen.ts";

const dev = readJson<{ label_policy: string }>(join(COMPONENTS, "dev", "multi-globs.json"));
const r = rng("multi-globs-test-v1");

const DIRS = ["src", "lib", "test", "packages", "app", "docs", "config", ".github"];
const SUB = ["api", "util", "core", "ui", "a", "b", "v2"];
const FILES = ["index.js", "ops.js", "ops.test.js", "a.ts", "b.js", "c.jsx", "README.md", ".env", "package.json", "x.spec.js", "main.go", "a.js"];
const FILE_GLOBS = ["*", "*.js", "*.test.js", "?.js", "?.ts", "[ab].js", "[!a]*.js", "*.[jt]s", "index.*", "ops.js", "package.json", ".env", "*.md"];

function glob(): string {
  const segs: string[] = [pick(r, DIRS)];
  const depth = int(r, 0, 2);
  for (let i = 0; i < depth; i++) segs.push(r() < 0.35 ? "**" : r() < 0.3 ? "*" : pick(r, SUB));
  if (r() < 0.15 && !segs.includes("**")) segs.push("**");
  segs.push(pick(r, FILE_GLOBS));
  if (r() < 0.12) segs[0] = "**";
  let g = segs.join("/").replace(/(\*\*\/)+\*\*\//g, "**/");
  if (r() < 0.1) g = `./${g}`;
  return g;
}

const RAND = "abcxyz";
function instSeg(s: string): string[] {
  if (s === "**") return Array.from({ length: int(r, 0, 2) }, () => pick(r, SUB));
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "*") out += Array.from({ length: int(r, 1, 4) }, () => pick(r, [...RAND])).join("");
    else if (ch === "?") out += pick(r, [...RAND]);
    else if (ch === "[") {
      const end = s.indexOf("]", i);
      const body = s.slice(i + 1, end);
      out += body.startsWith("!") ? pick(r, [..."xyz"].filter((c) => !body.includes(c))) : pick(r, [...body]);
      i = end;
    } else out += ch;
  }
  return [out];
}
function instantiate(g: string): string {
  return g.replace(/^\.\//, "").split("/").flatMap(instSeg).join("/");
}
function nearMiss(p: string): string {
  const segs = p.split("/");
  switch (int(r, 0, 5)) {
    case 0: return p.replace(/\.(\w+)$/, (_m, e: string) => `.${e}x`);
    case 1: return [...segs.slice(0, -1), pick(r, SUB), segs.at(-1)!].join("/");
    case 2: return segs.length > 1 ? segs.slice(1).join("/") : `x${p}`;
    case 3: return segs.map((s, i) => (i === 0 ? s.toUpperCase() : s)).join("/");
    case 4: return [pick(r, DIRS), ...segs.slice(1)].join("/");
    default: return p.replace(/\/([^/]+)$/, "/$1.bak");
  }
}
function randomPath(): string {
  const segs = [pick(r, DIRS)];
  for (let i = int(r, 0, 2); i > 0; i--) segs.push(pick(r, SUB));
  segs.push(pick(r, FILES));
  return segs.join("/");
}

type Pair = { glob: string; path: string; kind: string };
const pairs: Pair[] = [];
const seen = new Set<string>();
const add = (glob: string, path: string, kind: string) => {
  const k = `${glob}\u0000${path}`;
  if (seen.has(k) || path === "" || path.includes("//")) return;
  seen.add(k);
  pairs.push({ glob, path, kind });
};
for (let i = 0; i < 90; i++) {
  const g = glob();
  const m = instantiate(g);
  add(g, m, "instance");
  if (r() < 0.2) add(g, `./${m}`, "instance-dot-slash");
  add(g, nearMiss(m), "near-miss");
  if (r() < 0.5) add(g, randomPath(), "random");
}

// Python oracle, in one process.
const py = `
import json, sys
from pathlib import PurePosixPath
pairs = json.load(sys.stdin)
print(json.dumps([PurePosixPath(p).full_match(g) for g, p in pairs]))
`;
const strip = (s: string) => s.replace(/^\.\//, "");
const pyOut = JSON.parse(execFileSync("python3", ["-I", "-c", py], { input: JSON.stringify(pairs.map((p) => [strip(p.glob), strip(p.path)])), encoding: "utf8" })) as boolean[];

let disagreements = 0;
const dropped: Pair[] = [];
const cases = [];
let n = 0;
for (const [i, p] of pairs.entries()) {
  const g = strip(p.glob);
  const x = strip(p.path);
  const hasDot = x.split("/").some((s) => s.startsWith("."));
  const labels = [pyOut[i]!];
  if (!hasDot) labels.push(matchesGlob(x, g));
  if (labels.some((l) => l !== labels[0])) {
    disagreements++;
    dropped.push(p);
    continue;
  }
  const cat = g.includes("**") ? "globstar" : g.includes("[") ? "class" : g.includes("?") ? "question" : g.includes("*") ? "star" : "literal";
  cases.push({ id: `g-${String(++n).padStart(3, "0")}-${p.kind}`, category: cat, glob: p.glob, path: p.path, matches: labels[0]!, oracles: hasDot ? ["python-pathlib"] : ["python-pathlib", "node-matchesGlob"] });
}
const balanced = shuffle(r, cases);
const out = {
  split: "test",
  version: "1",
  description: "FROZEN test split for globMatch: random globs and paths labelled by independent reference matchers (Python pathlib full_match; Node path.matchesGlob where no dot segment is involved); pairs where they disagree are dropped. Generated by evals/components/sources/multi-globs/generate.ts; do not edit by hand.",
  label_policy: dev.label_policy,
  oracle: { python: execFileSync("python3", ["--version"], { encoding: "utf8" }).trim(), node: process.version, disagreements_dropped: disagreements, dropped },
  cases: balanced.sort((a, b) => (a.id < b.id ? -1 : 1)),
};
const sha = writeFixture(join(COMPONENTS, "test", "multi-globs.json"), out);
console.log(`test/multi-globs.json: ${cases.length} cases (${cases.filter((c) => c.matches).length} match), ${disagreements} oracle disagreements dropped, sha256 ${sha}`);

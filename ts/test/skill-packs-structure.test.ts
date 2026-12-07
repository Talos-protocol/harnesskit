import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Structural checks for the skill packs under repo-root `skills/` (doc 16 §3.1).
 * Self-contained on purpose: the skills runtime (`ts/src/skills/`) is built in
 * parallel, so this test carries its own tiny frontmatter reader.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
const HARNESSES = new Set(["shared", "coding", "triage", "research", "multi"]);
const KINDS = new Set(["golden", "real", "judged"]);
const MAX_BODY_LINES = 150;
const MAX_DESCRIPTION = 1024;
const RECOVERY_HEADING = "## If a step fails";

type Yaml = string | Yaml[] | { [k: string]: Yaml };

/** Enough YAML for skill frontmatter: maps by indentation, `>-`/`|` blocks, `[a, b]` flow lists, quoted scalars. */
export function parseFrontmatter(text: string): { data: Record<string, Yaml>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("no frontmatter block");
  const lines = m[1]!.split("\n");
  let i = 0;
  const indentOf = (l: string) => l.length - l.trimStart().length;
  const scalar = (v: string): Yaml => {
    const s = v.trim();
    if (s.startsWith("[") && s.endsWith("]")) {
      const inner = s.slice(1, -1).trim();
      return inner ? inner.split(",").map((x) => scalar(x) as string) : [];
    }
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
    return s.replace(/\s+#.*$/, "");
  };
  const block = (indent: number): { [k: string]: Yaml } => {
    const out: { [k: string]: Yaml } = {};
    while (i < lines.length) {
      const line = lines[i]!;
      if (!line.trim() || line.trimStart().startsWith("#")) {
        i++;
        continue;
      }
      const ind = indentOf(line);
      if (ind < indent) break;
      if (ind > indent) throw new Error(`unexpected indentation at frontmatter line ${i + 1}`);
      const kv = /^\s*([A-Za-z0-9_.-]+):(.*)$/.exec(line);
      if (!kv) throw new Error(`cannot parse frontmatter line ${i + 1}: ${line}`);
      const key = kv[1]!;
      const rest = kv[2]!.trim().replace(/^#.*$/, "");
      i++;
      if (rest === ">-" || rest === ">" || rest === "|" || rest === "|-") {
        const parts: string[] = [];
        while (i < lines.length && (!lines[i]!.trim() || indentOf(lines[i]!) > indent)) parts.push(lines[i++]!.trim());
        out[key] = rest.startsWith(">") ? parts.filter(Boolean).join(" ") : parts.join("\n").trim();
      } else if (rest === "") {
        const next = lines.slice(i).find((l) => l.trim());
        out[key] = next && indentOf(next) > indent ? block(indentOf(next)) : "";
      } else out[key] = scalar(rest);
    }
    return out;
  };
  return { data: block(0), body: m[2]! };
}

function findSkills(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...findSkills(p));
    else if (e === "SKILL.md") out.push(p);
  }
  return out;
}

/** Step headings: `### 3. Run the loop` (levels 2-4). */
function steps(body: string): { n: number; title: string; section: string[] }[] {
  const lines = body.split("\n");
  const out: { n: number; title: string; level: number; start: number; section: string[] }[] = [];
  lines.forEach((l, idx) => {
    const m = /^(#{2,4})\s+(\d+)\.\s+(.+?)\s*$/.exec(l);
    if (m) out.push({ n: Number(m[2]), title: m[3]!, level: m[1]!.length, start: idx, section: [] });
  });
  for (const s of out) {
    let end = lines.length;
    for (let j = s.start + 1; j < lines.length; j++) {
      const h = /^(#{1,6})\s/.exec(lines[j]!);
      if (h && h[1]!.length <= s.level) {
        end = j;
        break;
      }
    }
    s.section = lines.slice(s.start + 1, end);
  }
  return out;
}

const skillFiles = existsSync(ROOT) ? findSkills(ROOT) : [];

test("skill packs exist under repo-root skills/", () => {
  assert.ok(existsSync(ROOT), `missing ${ROOT}`);
  assert.ok(skillFiles.length >= 20, `expected at least 20 skills, found ${skillFiles.length}`);
  for (const h of ["shared", "coding", "triage", "research", "multi"]) assert.ok(existsSync(join(ROOT, h)), `missing pack skills/${h}`);
});

test("the frontmatter reader handles folded blocks, nesting and flow lists", () => {
  const { data, body } = parseFrontmatter("---\nname: x\ndescription: >-\n  one\n  two\nmetadata:\n  harnesskit:\n    gates: [a.b, c]\n    phase: p # note\n---\nBody\n");
  assert.equal(data["name"], "x");
  assert.equal(data["description"], "one two");
  assert.deepEqual(((data["metadata"] as Record<string, Yaml>)["harnesskit"] as Record<string, Yaml>)["gates"], ["a.b", "c"]);
  assert.equal(((data["metadata"] as Record<string, Yaml>)["harnesskit"] as Record<string, Yaml>)["phase"], "p");
  assert.equal(body, "Body\n");
});

const names = new Set<string>();

for (const file of skillFiles) {
  const dir = dirname(file);
  const rel = file.slice(ROOT.length + 1);
  test(`skill ${rel}`, () => {
    const { data, body } = parseFrontmatter(readFileSync(file, "utf8"));

    // Frontmatter (doc 16 §3.1)
    const name = data["name"];
    assert.equal(typeof name, "string", "name");
    assert.equal(name, basename(dir), "name equals the directory name");
    assert.match(name as string, /^[a-z0-9]+(-[a-z0-9]+)*$/, "name is kebab-case");
    assert.ok(!names.has(name as string), `duplicate skill name ${name}`);
    names.add(name as string);
    const description = data["description"];
    assert.equal(typeof description, "string", "description");
    assert.ok((description as string).length > 40, "description is substantive");
    assert.ok((description as string).length <= MAX_DESCRIPTION, `description is ${(description as string).length} chars (max ${MAX_DESCRIPTION})`);
    const hk = (data["metadata"] as Record<string, Yaml> | undefined)?.["harnesskit"] as Record<string, Yaml> | undefined;
    assert.ok(hk && typeof hk === "object", "metadata.harnesskit");
    const harness = hk["harness"] as string;
    assert.ok(HARNESSES.has(harness), `harness ${harness}`);
    assert.equal(harness, basename(dirname(dir)), "harness equals the pack directory");
    if (harness !== "shared") assert.ok(typeof hk["phase"] === "string" && hk["phase"], "phase is set for a harness skill");
    for (const k of ["gates", "guards", "tools"]) assert.ok(Array.isArray(hk[k]), `metadata.harnesskit.${k} is a list`);
    assert.ok((hk["tools"] as string[]).length > 0, "tools is not empty");

    // Body
    const bodyLines = body.replace(/\n+$/, "").split("\n");
    assert.ok(bodyLines.length <= MAX_BODY_LINES, `body is ${bodyLines.length} lines (max ${MAX_BODY_LINES})`);
    const st = steps(body);
    assert.ok(st.length >= 2, "has numbered steps");
    st.forEach((s, k) => {
      assert.equal(s.n, k + 1, `step ${s.title} is numbered ${s.n}, expected ${k + 1}`);
      assert.ok(s.section.some((l) => /^Done when:\s*\S/.test(l)), `step ${s.n} "${s.title}" has no "Done when:" line`);
    });
    // Gates run server-side on a submission, an integrity check, the finish, or a harness tool call (multi's task_submit).
    if ((hk["gates"] as string[]).length > 0) assert.match(body, /hk_(submit|verify|finish|call_tool)\(/, "a gated skill names the hk_* call that runs its gates");

    // Error-recovery table; "try again" alone is not a recovery.
    const at = bodyLines.indexOf(RECOVERY_HEADING);
    assert.ok(at >= 0, `missing "${RECOVERY_HEADING}" section`);
    const rows = bodyLines.slice(at + 1).filter((l) => l.startsWith("|") && !/^\|[\s|:-]+\|$/.test(l)).slice(1);
    assert.ok(rows.length >= 2, "the recovery table has at least two rows");
    for (const r of rows) {
      const last = r.split("|").map((c) => c.trim()).filter(Boolean).at(-1) ?? "";
      assert.doesNotMatch(last, /^(try again|retry|re-?run)\.?$/i, `recovery "${last}" is not a recovery`);
    }

    // Pointers resolve, and every reference file is pointed at.
    const refs = new Set([...body.matchAll(/references\/([\w.-]+\.md)/g)].map((m) => m[1]!));
    for (const r of refs) assert.ok(existsSync(join(dir, "references", r)), `references/${r} does not exist`);
    if (existsSync(join(dir, "references")))
      for (const f of readdirSync(join(dir, "references"))) assert.ok(refs.has(f), `references/${f} is not pointed at from the body`);
    for (const m of body.matchAll(/scripts\/([\w.-]+)/g)) assert.ok(existsSync(join(dir, "scripts", m[1]!)), `scripts/${m[1]} does not exist`);
    if (existsSync(join(dir, "scripts")))
      for (const f of readdirSync(join(dir, "scripts"))) assert.ok(body.includes(`scripts/${f}`), `scripts/${f} has no usage in the body`);

    // Evals
    const casesPath = join(dir, "evals", "cases.jsonl");
    assert.ok(existsSync(casesPath), "evals/cases.jsonl");
    const cases = readFileSync(casesPath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l, k) => {
        try {
          return JSON.parse(l) as { id: unknown; kind: unknown; prompt: unknown; expect: unknown };
        } catch {
          throw new Error(`evals/cases.jsonl line ${k + 1} is not JSON`);
        }
      });
    assert.ok(cases.length >= 5, `${cases.length} eval cases (min 5)`);
    const ids = new Set<string>();
    for (const c of cases) {
      assert.equal(typeof c.id, "string", "case id");
      assert.ok(!ids.has(c.id as string), `duplicate case id ${c.id}`);
      ids.add(c.id as string);
      assert.ok(KINDS.has(c.kind as string), `case ${c.id}: kind ${c.kind}`);
      assert.ok(typeof c.prompt === "string" && c.prompt.length > 10, `case ${c.id}: prompt`);
      assert.ok(c.expect && typeof c.expect === "object" && Object.keys(c.expect).length > 0, `case ${c.id}: expect names outcomes`);
    }
    for (const k of KINDS) assert.ok(cases.some((c) => c.kind === k), `no ${k} case`);

    const ablation = JSON.parse(readFileSync(join(dir, "evals", "ablation.json"), "utf8")) as { sections: string[]; models: string[] };
    assert.deepEqual(ablation.sections, st.map((s) => s.title), "ablation sections equal the step headings");
    assert.deepEqual(ablation.models, ["tier-a", "tier-b"]);
  });
}

test("skills/README.md lists every skill", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const f of skillFiles) assert.ok(readme.includes(`\`${basename(dirname(f))}\``), `README does not list ${basename(dirname(f))}`);
});

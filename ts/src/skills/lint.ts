/**
 * Skill linter (doc 16 §3.1–3.2). Rule ids are stable; each rule has one fixed severity.
 *
 * Step convention (content authors follow this):
 *   A step is a numbered heading (`## 1. Title`, `### Step 2: Title`) or a top-level ordered-list
 *   item (`1. Title` at column 0) outside a numbered-heading section. Ordered lists inside a
 *   numbered-heading section are sub-steps and are not checked one by one. Use `-` bullets for
 *   ordered enumerations that are not steps.
 *   Every step contains a line `Done when: <observable state>` (bold `**Done when:**` is fine),
 *   written as the step's last line: for a list step, indented under the item; for a heading step,
 *   anywhere in its section. The state names something checkable: a command's exit code, a file,
 *   a field's value, a gate result, a count.
 *
 * Recovery table convention: a markdown table whose header has a condition column (Symptom,
 * Error, Failure, If, When, ...) and a recovery column (Recovery, Fix, Action, Then, ...). Each
 * recovery names a different action; "Try again" / "Retry" alone does not count.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import { EVERY_PHASE, isMap, SHARED_HARNESS } from "./pack.ts";
import type { Skill, SkillPack } from "./pack.ts";
import type { YamlValue } from "./yaml.ts";

export type Severity = "error" | "warn";

export interface LintIssue {
  rule: RuleId;
  severity: Severity;
  message: string;
  /** 1-based line in `file`. */
  line?: number;
  /** Absolute path of the file the issue is about (SKILL.md unless stated). */
  file?: string;
  /** The skill's name (or directory name when the name is unusable). */
  skill?: string;
}

export const LINT_RULES = {
  "frontmatter-parse": { severity: "error", summary: "SKILL.md has a parseable YAML frontmatter block" },
  "frontmatter-unknown-key": { severity: "warn", summary: "Top-level frontmatter keys are known to the Agent Skills spec or Claude Code (others are stripped on compile)" },
  "name-format": { severity: "error", summary: "name is kebab-case and at most 53 characters (harnesskit-<name> ≤ 64)" },
  "name-dir-mismatch": { severity: "error", summary: "name equals the skill directory name" },
  "description-missing": { severity: "error", summary: "description is a non-empty string" },
  "description-length": { severity: "error", summary: "description is at most 1024 characters" },
  "description-first-person": { severity: "error", summary: "description has no first person (I, my, me)" },
  "description-trigger": { severity: "warn", summary: "description front-loads an action or a trigger (\"Use when ...\")" },
  "body-length": { severity: "error", summary: "body is at most 150 lines" },
  "body-length-warn": { severity: "warn", summary: "body is at most 120 lines" },
  "step-completion": { severity: "error", summary: "every numbered step has a non-empty \"Done when:\" line" },
  "step-criterion-vague": { severity: "warn", summary: "\"Done when:\" names an observable state" },
  "step-single-objective": { severity: "warn", summary: "a step title carries one objective (no \", then\" / \";\")" },
  "recovery-missing": { severity: "warn", summary: "a skill with steps has an error-recovery table" },
  "recovery-retry": { severity: "error", summary: "a recovery is more than \"try again\"" },
  "reference-missing": { severity: "error", summary: "every references/ pointer resolves to a file" },
  "reference-orphan": { severity: "warn", summary: "every references/ file is reachable from the body" },
  "script-missing": { severity: "error", summary: "every scripts/ pointer resolves to a file" },
  "negation-density": { severity: "warn", summary: "few lines steer by \"don't / never / do not\" without a positive target" },
  "meta-missing": { severity: "error", summary: "metadata.harnesskit is present" },
  "meta-harness": { severity: "error", summary: "metadata.harnesskit.harness equals the harness directory" },
  "meta-phase": { severity: "error", summary: "phase is set unless the harness is shared, and is a phase id, a list of ids, or \"*\"" },
  "meta-ids": { severity: "error", summary: "gates, guards and tools are lists of dotted ids (tools need a namespace)" },
  "meta-version": { severity: "warn", summary: "version is semver" },
  "meta-unknown-key": { severity: "warn", summary: "metadata.harnesskit has only known keys" },
  "evals-missing": { severity: "error", summary: "evals/cases.jsonl exists" },
  "evals-cases": { severity: "error", summary: "evals/cases.jsonl has at least 3 valid cases (kind golden, real or judged)" },
  "evals-ablation": { severity: "error", summary: "evals/ablation.json is valid ({sections: [...], models: [...]})" },
  "evals-ablation-section": { severity: "warn", summary: "every ablation section names a heading in the body" },
  "host-gate-tool": { severity: "error", summary: "a skill with gates names hk_submit or hk_verify" },
  "host-tool-unknown": { severity: "error", summary: "every hk_* name is a real HarnessKit MCP tool" },
  "pack-duplicate-name": { severity: "error", summary: "skill names are unique across the pack" },
  "pack-description-overlap": { severity: "warn", summary: "no two descriptions overlap heavily (token Jaccard ≥ 0.6)" },
} as const satisfies Record<string, { severity: Severity; summary: string }>;

export type RuleId = keyof typeof LINT_RULES;

/** Agent Skills spec fields plus Claude Code's extensions; anything else draws a warning. */
export const SPEC_FIELDS = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"] as const;
export const CLAUDE_CODE_FIELDS = ["disable-model-invocation", "user-invocable", "argument-hint", "context", "agent", "model", "hooks", "paths"] as const;
const KNOWN_TOP = new Set<string>([...SPEC_FIELDS, ...CLAUDE_CODE_FIELDS]);
const KNOWN_META = new Set(["harness", "phase", "gates", "guards", "tools", "version"]);
/** doc 16 §3.9. */
export const HK_TOOLS = ["hk_open", "hk_status", "hk_call_tool", "hk_submit", "hk_verify", "hk_finish"] as const;

export const NAME_PREFIX = "harnesskit-";
const MAX_NAME = 64 - NAME_PREFIX.length;
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ID = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;
/** Tool ids are the names on the wire: `namespace_action` (Anthropic and OpenAI reject dots). */
const TOOL_ID = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
const PHASE_ID = /^[a-z][a-z0-9_-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const CASE_KINDS = new Set(["golden", "real", "judged"]);

export const BODY_MAX_LINES = 150;
export const BODY_WARN_LINES = 120;
export const DESCRIPTION_MAX = 1024;
export const OVERLAP_THRESHOLD = 0.6;

/* --------------------------------- skills --------------------------------- */

export function lintSkill(skill: Skill): LintIssue[] {
  const out: LintIssue[] = [];
  const who = skill.name || skill.dirName;
  const add = (rule: RuleId, message: string, line?: number, file = skill.path) => {
    const issue: LintIssue = { rule, severity: LINT_RULES[rule].severity, message, file, skill: who };
    if (line !== undefined) issue.line = line;
    out.push(issue);
  };
  const keyLine = (path: string) => skill.keyLines[path];
  const body = analyzeBody(skill);

  lintFrontmatter(skill, add, keyLine);
  lintMeta(skill, add, keyLine);
  lintBody(skill, body, add);
  lintPointers(skill, body, add);
  lintEvals(skill, body, add);
  return out;
}

type Add = (rule: RuleId, message: string, line?: number, file?: string) => void;

function lintFrontmatter(skill: Skill, add: Add, keyLine: (p: string) => number | undefined) {
  const fm = skill.frontmatter;
  for (const key of Object.keys(fm)) {
    if (!KNOWN_TOP.has(key)) add("frontmatter-unknown-key", `unknown frontmatter key "${key}"; hosts may reject it and compileForHost strips it (put HarnessKit data under metadata.harnesskit)`, keyLine(key));
  }

  const name = fm.name;
  if (typeof name !== "string" || name === "") {
    add("name-format", "name is missing; set it to the directory name", keyLine("name") ?? 1);
  } else {
    if (!KEBAB.test(name)) add("name-format", `name "${name}" is not kebab-case (lowercase letters, digits, single hyphens)`, keyLine("name"));
    else if (name.length > MAX_NAME) add("name-format", `name is ${name.length} characters; at most ${MAX_NAME} so that ${NAME_PREFIX}<name> fits the 64-character limit`, keyLine("name"));
    if (name !== skill.dirName) add("name-dir-mismatch", `name "${name}" differs from its directory "${skill.dirName}"`, keyLine("name"));
  }

  const desc = typeof fm.description === "string" ? fm.description.trim() : "";
  const dl = keyLine("description") ?? 1;
  if (desc === "") {
    add("description-missing", "description is missing or empty; front-load what the skill does and when to use it", dl);
    return;
  }
  if (desc.length > DESCRIPTION_MAX) add("description-length", `description is ${desc.length} characters; at most ${DESCRIPTION_MAX}`, dl);
  const unquoted = desc.replace(/"[^"]*"|“[^”]*”|'[^']*'(?!\w)/g, " ");
  const fp = /(?<![\w'/])(I|I'm|I'll|I've|I'd)(?![\w'/])|\b([Mm]y|[Mm]e|[Mm]ine|[Mm]yself)\b/.exec(unquoted);
  if (fp) add("description-first-person", `description uses the first person ("${fp[0]}"); write it in the third person or imperative`, dl);
  const FILLER = new Set(["this", "these", "that", "a", "an", "the", "it", "its", "skill", "helps", "helper", "allows", "provides", "contains", "used", "our", "we", "you", "here", "about", "description", "general", "various", "some"]);
  const first = (/^[A-Za-z']+/.exec(desc)?.[0] ?? "").toLowerCase();
  const trigger = /\b(use (when|for|to|if|after|before|on|while)|when (the|a|an|you|asked)|triggers?\b|invoke when)/i.test(desc.slice(0, 250));
  if (FILLER.has(first) && !trigger) {
    add("description-trigger", `description opens with "${first}" and names no trigger; start with the action (a verb) or "Use when ..."`, dl);
  }
}

function lintMeta(skill: Skill, add: Add, keyLine: (p: string) => number | undefined) {
  const md = skill.frontmatter.metadata;
  const hk = isMap(md) ? md.harnesskit : undefined;
  if (!isMap(hk)) {
    add("meta-missing", `metadata.harnesskit is missing; add harness: ${skill.harness}${skill.harness === SHARED_HARNESS ? "" : " and phase"}`, keyLine("metadata") ?? 1);
    return;
  }
  const line = (k: string) => keyLine(`metadata.harnesskit.${k}`) ?? keyLine("metadata.harnesskit");
  for (const k of Object.keys(hk)) {
    if (!KNOWN_META.has(k)) add("meta-unknown-key", `unknown key metadata.harnesskit.${k}; known keys: ${[...KNOWN_META].join(", ")}`, line(k));
  }

  const harness = hk.harness;
  if (typeof harness !== "string" || harness === "") add("meta-harness", `metadata.harnesskit.harness is missing; set it to "${skill.harness}"`, line("harness"));
  else if (harness !== skill.harness) add("meta-harness", `metadata.harnesskit.harness is "${harness}" but the skill lives under "${skill.harness}/"`, line("harness"));

  const shared = (typeof harness === "string" ? harness : skill.harness) === SHARED_HARNESS;
  const phase = hk.phase;
  if (phase === undefined || phase === null) {
    if (!shared) add("meta-phase", "metadata.harnesskit.phase is required for a harness skill (the kernel phase id it drives)", line("harness"));
  } else {
    const list = Array.isArray(phase) ? phase : [phase];
    const bad = list.filter((p) => typeof p !== "string" || (p !== EVERY_PHASE && !PHASE_ID.test(p)));
    if (list.length === 0 || bad.length) {
      add("meta-phase", `metadata.harnesskit.phase must be a phase id, a list of ids, or "${EVERY_PHASE}"; got ${JSON.stringify(phase)}`, line("phase"));
    }
  }

  for (const field of ["gates", "guards", "tools"] as const) {
    const v = hk[field];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) {
      add("meta-ids", `${field} must be a list of ids, e.g. ${field}: [${JSON.stringify(v)}]`, line(field));
      continue;
    }
    const re = field === "tools" ? TOOL_ID : ID;
    const seen = new Set<string>();
    for (const id of v) {
      if (typeof id !== "string" || !re.test(id)) {
        add("meta-ids", `${field}: ${JSON.stringify(id)} is not a ${field === "tools" ? "wire-safe tool id (namespace_action, lower snake case)" : "dotted id (lowercase segments joined by '.')"}`, line(field));
      } else if (seen.has(id)) {
        add("meta-ids", `${field}: "${id}" is listed twice`, line(field));
      }
      if (typeof id === "string") seen.add(id);
    }
  }

  const version = hk.version;
  if (version === undefined || version === null) add("meta-version", "metadata.harnesskit.version is missing; start at 0.1.0", keyLine("metadata.harnesskit"));
  else if (typeof version !== "string" || !SEMVER.test(version)) add("meta-version", `version ${JSON.stringify(version)} is not semver (e.g. 0.1.0)`, line("version"));
}

/* ----------------------------------- body ---------------------------------- */

interface Heading {
  idx: number;
  level: number;
  text: string;
}
interface Step {
  /** Body index of the step's first line. */
  idx: number;
  title: string;
  /** Body indexes covered by the step. */
  start: number;
  end: number;
}
interface Body {
  lines: string[];
  fence: boolean[];
  headings: Heading[];
  steps: Step[];
  /** Map a body index to a SKILL.md line. */
  at(idx: number): number;
}

const DONE = /^\s*(?:[-*]\s+)?(?:\*\*|__)?Done when(?:\*\*|__)?\s*:(?:\*\*|__)?(.*)$/i;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const HEADING_STEP = /^(?:step\s+\d+\b[.):]?|\d+[.)])\s*/i;
const LIST_STEP = /^(\d+)[.)]\s+(.*)$/;

function analyzeBody(skill: Skill): Body {
  const lines = skill.body.split(/\r?\n/);
  const fence: boolean[] = [];
  let open: string | null = null;
  for (const l of lines) {
    const m = /^\s*(```+|~~~+)/.exec(l);
    if (open) {
      fence.push(true);
      if (m && m[1]![0] === open[0] && m[1]!.length >= open.length) open = null;
    } else if (m) {
      fence.push(true);
      open = m[1]!;
    } else fence.push(false);
  }
  const headings: Heading[] = [];
  lines.forEach((l, idx) => {
    const m = !fence[idx] && HEADING.exec(l);
    if (m) headings.push({ idx, level: m[1]!.length, text: m[2]! });
  });

  const steps: Step[] = [];
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const [hi, h] of headings.entries()) {
    if (!HEADING_STEP.test(h.text)) continue;
    const next = headings.slice(hi + 1).find((x) => x.level <= h.level);
    const end = next ? next.idx - 1 : lines.length - 1;
    for (let i = h.idx; i <= end; i++) covered[i] = true;
    steps.push({ idx: h.idx, title: h.text.replace(HEADING_STEP, ""), start: h.idx, end });
  }
  for (let i = 0; i < lines.length; i++) {
    if (covered[i] || fence[i]) continue;
    const m = LIST_STEP.exec(lines[i]!);
    if (!m) continue;
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (fence[j]) {
        if (/^\s+/.test(l) || l === "") {
          end = j;
          continue;
        }
        break;
      }
      if (l.trim() === "") continue;
      if (/^\s+\S/.test(l)) {
        end = j;
        continue;
      }
      // Lazy continuation: a column-0 line straight after a non-blank item line.
      const prevBlank = lines[j - 1]!.trim() === "";
      if (!prevBlank && !/^(#|\||[-*+]\s|>|\d+[.)]\s|```|~~~)/.test(l)) {
        end = j;
        continue;
      }
      break;
    }
    steps.push({ idx: i, title: m[2]!, start: i, end });
  }
  steps.sort((a, b) => a.idx - b.idx);
  return { lines, fence, headings, steps, at: (idx) => skill.bodyStartLine + idx };
}

const CONCRETE =
  /`|\d|\bhk_\w+|\b(exits?|pass(es|ed)?|fail(s|ed)?|red|green|returns?|prints?|outputs?|exists?|contains?|match(es)?|equals?|lists?|listed|holds?|records?|recorded|written|writes|reports?|shows?|names?|empty|every|each|all|none|zero|appears?|present|absent|created|deleted|removed|committed)\b/i;
const VAGUE = /\b(understand\w*|feel\w*|confiden\w*|seems?|looks? (good|fine|right|ok(ay)?)|reasonabl\w*|appropriate\w*|sufficient\w*|enough|properly|makes sense|as needed|satisf\w*|comfortable|happy)\b/i;
const NEGATION = /\b(don['’]?t|do not|never|must not|mustn['’]?t|should not|shouldn['’]?t|avoid)\b/i;
const PAIRED = /\b(instead|rather|in place of|only)\b|→|->|;\s*\S|:\s+\S/i;
const RETRY_ONLY = /^(try( it)? again|retry( it)?|re-?run( it| the step| the command)?|run (it )?again|repeat( it| the step)?|try once more)( later| once more)?$/;

function lintBody(skill: Skill, b: Body, add: Add) {
  // Length, ignoring leading and trailing blank lines.
  let first = 0;
  let last = b.lines.length - 1;
  while (first <= last && b.lines[first]!.trim() === "") first++;
  while (last >= first && b.lines[last]!.trim() === "") last--;
  const count = last - first + 1;
  if (count > BODY_MAX_LINES) {
    add("body-length", `body is ${count} lines; at most ${BODY_MAX_LINES}. Move reference material to references/ behind a pointer`, b.at(first + BODY_MAX_LINES));
  } else if (count > BODY_WARN_LINES) {
    add("body-length-warn", `body is ${count} lines; aim for ${BODY_WARN_LINES} or fewer`, b.at(first + BODY_WARN_LINES));
  }

  // Steps.
  for (const step of b.steps) {
    let done: { idx: number; text: string } | undefined;
    for (let i = step.start; i <= step.end; i++) {
      if (b.fence[i]) continue;
      const m = DONE.exec(b.lines[i]!);
      if (m) done = { idx: i, text: m[1]!.replace(/(\*\*|__)\s*$/, "").trim() };
    }
    const label = `step "${truncate(step.title)}"`;
    if (!done) {
      add("step-completion", `${label} has no "Done when:" line; end it with the observable state that shows it is complete`, b.at(step.idx));
    } else if (done.text === "") {
      add("step-completion", `${label} has an empty "Done when:" line`, b.at(done.idx));
    } else if (VAGUE.test(done.text) || !CONCRETE.test(done.text)) {
      add("step-criterion-vague", `${label}: "Done when: ${truncate(done.text)}" is not checkable; name an exit code, file, field, gate or count`, b.at(done.idx));
    }
    if (!/^(if|when)\b/i.test(step.title) && /,?\s+then\s+|;\s|\band then\b/i.test(step.title)) {
      add("step-single-objective", `${label} carries more than one objective; split it into separate steps`, b.at(step.idx));
    }
  }

  // Recovery tables.
  const tables = findTables(b);
  const recovery = tables.filter((t) => t.recoveryCol !== -1);
  if (b.steps.length > 0 && recovery.length === 0) {
    add("recovery-missing", "no error-recovery table; add | Symptom | Recovery | rows for the failures each step can hit");
  }
  for (const t of recovery) {
    for (const row of t.rows) {
      const cell = (row.cells[t.recoveryCol] ?? "").replace(/[`*_.!]/g, "").trim().toLowerCase();
      if (RETRY_ONLY.test(cell)) {
        add("recovery-retry", `recovery "${row.cells[t.recoveryCol]!.trim()}" only retries; name what to change before the next attempt`, b.at(row.idx));
      }
    }
  }

  // Negation density.
  let content = 0;
  const unpaired: number[] = [];
  b.lines.forEach((l, i) => {
    if (b.fence[i] || l.trim() === "" || /^\s*\|?\s*:?-{3,}/.test(l)) return;
    content++;
    if (NEGATION.test(l) && !PAIRED.test(l.replace(DONE, ""))) unpaired.push(i);
  });
  if ((unpaired.length >= 3 && unpaired.length / Math.max(content, 1) >= 0.08) || unpaired.length >= 8) {
    add(
      "negation-density",
      `${unpaired.length} of ${content} lines steer by prohibition (lines ${unpaired.map((i) => b.at(i)).join(", ")}); state the target behaviour, or pair each guardrail with what to do instead`,
      b.at(unpaired[0]!),
    );
  }

  // Host mode.
  const meta = skill.metadata;
  const text = b.lines.join("\n");
  if (meta && meta.gates.length > 0 && !/\bhk_(submit|verify)\b/.test(text)) {
    add("host-gate-tool", `the skill has gates (${meta.gates.join(", ")}) but never names hk_submit or hk_verify; say which MCP tool submits or verifies the gated step`);
  }
  const known = new Set<string>(HK_TOOLS);
  b.lines.forEach((l, i) => {
    for (const m of l.matchAll(/\bhk_[a-z_]+\b/g)) {
      if (!known.has(m[0])) add("host-tool-unknown", `"${m[0]}" is not a HarnessKit MCP tool; known: ${HK_TOOLS.join(", ")}`, b.at(i));
    }
  });
}

interface Table {
  recoveryCol: number;
  rows: { idx: number; cells: string[] }[];
}

function findTables(b: Body): Table[] {
  const out: Table[] = [];
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split(/(?<!\\)\|/);
  for (let i = 0; i < b.lines.length - 1; i++) {
    if (b.fence[i] || !b.lines[i]!.trim().startsWith("|")) continue;
    if (!/^\s*\|?\s*:?-{3,}/.test(b.lines[i + 1]!)) continue;
    const header = cells(b.lines[i]!).map((c) => c.trim().toLowerCase());
    const cond = header.findIndex((h) => /symptom|error|failure|fail|problem|^if\b|^when\b|cause|signal|situation|gate|issue/.test(h));
    const rec = header.findIndex((h, k) => k !== cond && /recover|fix|action|remed|resolution|response|what to do|do this|^then\b/.test(h));
    const rows: Table["rows"] = [];
    let j = i + 2;
    for (; j < b.lines.length && !b.fence[j] && b.lines[j]!.trim().startsWith("|"); j++) rows.push({ idx: j, cells: cells(b.lines[j]!) });
    out.push({ recoveryCol: cond !== -1 ? rec : -1, rows });
    i = j - 1;
  }
  return out;
}

/* --------------------------------- pointers -------------------------------- */

const pointerRe = (folder: string) => new RegExp(`(?:^|[\\s(\\[\`"'])(?:\\./)?${folder}/([A-Za-z0-9._/-]*[A-Za-z0-9_-])`, "g");

function lintPointers(skill: Skill, b: Body, add: Add) {
  const refRoot = join(skill.dir, "references");
  const files = skill.references();
  const reachable = new Set<string>();
  const queue: string[] = [];
  const reach = (rel: string): boolean => {
    const clean = normalize(rel).split(sep).join("/");
    if (clean.startsWith("..")) return false;
    const full = join(refRoot, clean);
    const hits = files.filter((f) => f === clean || f === `${clean}.md` || f.startsWith(`${clean}/`));
    if (hits.length === 0 && !(existsSync(full) && statSync(full).isFile())) return false;
    for (const h of hits) {
      if (!reachable.has(h)) {
        reachable.add(h);
        if (h.endsWith(".md")) queue.push(h);
      }
    }
    return true;
  };

  b.lines.forEach((l, i) => {
    for (const m of l.matchAll(pointerRe("references"))) {
      if (!reach(m[1]!)) add("reference-missing", `the body points at references/${m[1]} but no such file exists`, b.at(i));
    }
    for (const m of l.matchAll(pointerRe("scripts"))) {
      const full = join(skill.dir, "scripts", m[1]!);
      if (!existsSync(full)) add("script-missing", `the body points at scripts/${m[1]} but no such file exists`, b.at(i));
    }
  });
  // References may point at each other: by references/x path or by a relative markdown link.
  while (queue.length) {
    const rel = queue.shift()!;
    const text = readFileSync(join(refRoot, rel), "utf8");
    for (const m of text.matchAll(pointerRe("references"))) reach(m[1]!);
    for (const m of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1]!;
      if (/^[a-z]+:/i.test(target) || target.startsWith("/")) continue;
      const fromSkill = relative(refRoot, join(refRoot, dirname(rel), target));
      reach(fromSkill);
    }
  }
  for (const f of files) {
    if (!reachable.has(f)) add("reference-orphan", `references/${f} is not reachable from the body; point at it where it is needed, or delete it`, undefined, join(refRoot, f));
  }
}

/* ----------------------------------- evals --------------------------------- */

function lintEvals(skill: Skill, b: Body, add: Add) {
  const casesPath = join(skill.dir, "evals", "cases.jsonl");
  if (!existsSync(casesPath)) {
    add("evals-missing", "evals/cases.jsonl is missing; add at least 3 cases ({id, kind: golden|real|judged, prompt, expect})", undefined, casesPath);
  } else {
    let valid = 0;
    const ids = new Set<string>();
    readFileSync(casesPath, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (line.trim() === "") return;
        const bad = (msg: string) => add("evals-cases", msg, i + 1, casesPath);
        let c: unknown;
        try {
          c = JSON.parse(line);
        } catch {
          return bad("not valid JSON");
        }
        if (!isMap(c as YamlValue)) return bad("a case must be a JSON object");
        const o = c as Record<string, unknown>;
        if (typeof o.id !== "string" || o.id === "") return bad('missing string "id"');
        if (ids.has(o.id)) return bad(`duplicate id "${o.id}"`);
        ids.add(o.id);
        if (typeof o.kind !== "string" || !CASE_KINDS.has(o.kind)) return bad(`case "${o.id}": kind ${JSON.stringify(o.kind)} must be golden, real or judged`);
        if (typeof o.prompt !== "string" || o.prompt.trim() === "") return bad(`case "${o.id}": missing string "prompt"`);
        if (o.expect === null || typeof o.expect !== "object" || Array.isArray(o.expect)) return bad(`case "${o.id}": "expect" must be an object`);
        valid++;
      });
    if (valid < 3) add("evals-cases", `evals/cases.jsonl needs at least 3 valid cases (found ${valid})`, undefined, casesPath);
  }

  const ablPath = join(skill.dir, "evals", "ablation.json");
  if (!existsSync(ablPath)) {
    add("evals-ablation", 'evals/ablation.json is missing; add {"sections": [heading, ...], "models": ["tier-a", ...]}', undefined, ablPath);
    return;
  }
  let abl: unknown;
  try {
    abl = JSON.parse(readFileSync(ablPath, "utf8"));
  } catch (e) {
    add("evals-ablation", `evals/ablation.json is not valid JSON: ${(e as Error).message}`, undefined, ablPath);
    return;
  }
  const o = (abl ?? {}) as Record<string, unknown>;
  const strList = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim() !== "");
  if (typeof abl !== "object" || abl === null || Array.isArray(abl) || !strList(o.sections) || !strList(o.models)) {
    add("evals-ablation", 'evals/ablation.json must be {"sections": [non-empty list of headings], "models": [non-empty list of model tiers]}', undefined, ablPath);
    return;
  }
  // Step headings carry a number (`1. Run it`, `Step 2: Submit`); a section names the title.
  const title = (t: string) => t.trim().toLowerCase().replace(/^(step\s+)?\d+\s*[.:)]\s*/, "");
  const headings = new Set(b.headings.flatMap((h) => [h.text.trim().toLowerCase(), title(h.text)]));
  for (const s of o.sections as string[]) {
    if (!headings.has(s.trim().toLowerCase()) && !headings.has(title(s))) add("evals-ablation-section", `ablation section "${s}" is not a heading in SKILL.md`, undefined, ablPath);
  }
}

/* ----------------------------------- pack ---------------------------------- */

export function lintPack(pack: SkillPack): LintIssue[] {
  const out: LintIssue[] = [];
  for (const p of pack.problems) {
    const issue: LintIssue = { rule: "frontmatter-parse", severity: "error", message: p.message, file: p.path };
    if (p.line !== undefined) issue.line = p.line;
    out.push(issue);
  }
  const label = (s: Skill) => `${s.harness}/${s.dirName}`;
  const byName = new Map<string, Skill[]>();
  for (const s of pack.skills) if (s.name) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  for (const [name, list] of byName) {
    if (list.length > 1) {
      out.push({
        rule: "pack-duplicate-name",
        severity: "error",
        message: `name "${name}" is used by ${list.map(label).join(" and ")}; skill names must be unique across the pack`,
        file: list[1]!.path,
        skill: name,
      });
    }
  }
  const tokens = pack.skills.map((s) => tokenize(s.description));
  for (let i = 0; i < pack.skills.length; i++) {
    for (let j = i + 1; j < pack.skills.length; j++) {
      const a = pack.skills[i]!;
      const c = pack.skills[j]!;
      if (a.name === c.name) continue;
      const score = jaccard(tokens[i]!, tokens[j]!);
      if (score >= OVERLAP_THRESHOLD) {
        out.push({
          rule: "pack-description-overlap",
          severity: "warn",
          message: `descriptions of ${label(a)} and ${label(c)} overlap (token Jaccard ${score.toFixed(2)}); give each a distinct trigger`,
          file: c.path,
          skill: c.name,
        });
      }
    }
  }
  return out;
}

const STOP = new Set(
  "a an and or the to of for in on with when use used using is are be by as at from into this that it its after before if any all your you their them they not no".split(" "),
);

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !STOP.has(w))
      .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function truncate(s: string, n = 60): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

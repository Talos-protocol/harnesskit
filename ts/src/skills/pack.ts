/**
 * Skill pack loader (doc 16 §3.1–3.2).
 *
 * A pack root holds `<harness>/<skill>/SKILL.md`; `shared/` is the harness for skills that serve
 * every harness. Directories starting with "." are skipped, as are loose files at the root.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { parseYaml, YamlError } from "./yaml.ts";
import type { YamlValue } from "./yaml.ts";

export const SHARED_HARNESS = "shared";
/** `phase: "*"` on a skill means "load in every phase". */
export const EVERY_PHASE = "*";

/** The normalized `metadata.harnesskit` block. Raw values stay on `Skill.frontmatter`. */
export interface HarnessKitSkillMeta {
  harness: string;
  /** The raw `phase` value: one phase id, a list of ids, or "*". */
  phase?: string | string[];
  /** `phase` as a list. Empty for a shared skill without a phase (loaded on demand only). */
  phases: string[];
  gates: string[];
  guards: string[];
  tools: string[];
  version?: string;
}

export interface Skill {
  name: string;
  description: string;
  /** Markdown after the closing `---`, verbatim. */
  body: string;
  /** Absolute skill directory. */
  dir: string;
  /** Absolute path of SKILL.md. */
  path: string;
  /** The skill directory's own name (should equal `name`). */
  dirName: string;
  /** The harness directory the skill lives in (`shared` for shared skills). */
  harness: string;
  /** Every frontmatter key as parsed. */
  frontmatter: Record<string, YamlValue>;
  /** 1-based SKILL.md line of the first body line. */
  bodyStartLine: number;
  /** 1-based SKILL.md line of each top-level and nested frontmatter key, keyed by dotted path. */
  keyLines: Record<string, number>;
  metadata: HarnessKitSkillMeta | undefined;
  /** File names under references/ (recursive, "/"-separated), sorted. */
  references(): string[];
  /** Load `references/<name>` on demand. ".md" is optional; a leading "references/" is accepted. */
  reference(name: string): string;
}

export interface LoadProblem {
  /** Absolute SKILL.md path. */
  path: string;
  message: string;
  line?: number;
}

export interface SkillPack {
  root: string;
  skills: Skill[];
  /** SKILL.md files that could not be parsed. They are absent from `skills`. */
  problems: LoadProblem[];
  /** The skills that drive `phase` of `harness`, then shared skills marked for that phase or every phase. */
  forPhase(harness: string, phase: string): Skill[];
  /** Name and description of every skill, sorted by name: the always-loaded skill index. */
  index(): { name: string; description: string }[];
}

export class SkillLoadError extends Error {
  readonly path: string;
  readonly line: number | undefined;
  /** The message without the path prefix. */
  readonly detail: string;
  constructor(path: string, message: string, line?: number) {
    super(line === undefined ? `${path}: ${message}` : `${path}:${line}: ${message}`);
    this.name = "SkillLoadError";
    this.path = path;
    this.line = line;
    this.detail = message;
  }
}

export function loadSkillPack(dir: string): SkillPack {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`skill pack root ${dir} is not a directory`);
  const skills: Skill[] = [];
  const problems: LoadProblem[] = [];
  for (const harness of listDirs(dir)) {
    for (const name of listDirs(join(dir, harness))) {
      const skillDir = join(dir, harness, name);
      if (!existsSync(join(skillDir, "SKILL.md"))) continue;
      try {
        skills.push(loadSkill(skillDir, harness));
      } catch (e) {
        if (!(e instanceof SkillLoadError)) throw e;
        problems.push(e.line === undefined ? { path: e.path, message: e.detail } : { path: e.path, message: e.detail, line: e.line });
      }
    }
  }
  skills.sort((a, b) => cmp(a.harness, b.harness) || cmp(a.name, b.name) || cmp(a.dir, b.dir));
  return {
    root: dir,
    skills,
    problems,
    forPhase(harness, phase) {
      const own = skills.filter((s) => s.harness === harness && s.harness !== SHARED_HARNESS && matchesPhase(s, phase));
      const shared = skills.filter((s) => s.harness === SHARED_HARNESS && matchesPhase(s, phase));
      return [...own, ...shared];
    },
    index() {
      return skills.map((s) => ({ name: s.name, description: s.description })).sort((a, b) => cmp(a.name, b.name));
    },
  };
}

function matchesPhase(s: Skill, phase: string): boolean {
  const phases = s.metadata?.phases ?? [];
  return phases.includes(EVERY_PHASE) || phases.includes(phase);
}

/** Load one skill directory. `harness` defaults to the parent directory's name. */
export function loadSkill(dir: string, harness?: string): Skill {
  const path = join(dir, "SKILL.md");
  const dirName = dir.split(sep).filter(Boolean).pop() ?? dir;
  const owner = harness ?? dir.split(sep).filter(Boolean).slice(-2, -1)[0] ?? "";
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new SkillLoadError(path, "SKILL.md is missing or unreadable");
  }
  const { yaml, body, yamlStartLine, bodyStartLine } = splitFrontmatter(text, path);
  let frontmatter: Record<string, YamlValue>;
  try {
    frontmatter = parseYaml(yaml);
  } catch (e) {
    if (e instanceof YamlError) throw new SkillLoadError(path, e.message.replace(/^line \d+: /, ""), e.line + yamlStartLine - 1);
    throw e;
  }
  const keyLines = mapKeyLines(yaml, yamlStartLine);
  const refRoot = join(dir, "references");
  return {
    name: typeof frontmatter.name === "string" ? frontmatter.name : "",
    description: typeof frontmatter.description === "string" ? frontmatter.description.trim() : "",
    body,
    dir,
    path,
    dirName,
    harness: owner,
    frontmatter,
    bodyStartLine,
    keyLines,
    metadata: normalizeMeta(frontmatter),
    references: () => (existsSync(refRoot) ? listFiles(refRoot) : []),
    reference(name: string) {
      let rel = name.startsWith("references/") ? name.slice("references/".length) : name;
      if (isAbsolute(rel) || normalize(rel).split(/[\\/]/).includes("..")) {
        throw new Error(`reference "${name}" points outside references/`);
      }
      const candidates = rel.endsWith(".md") ? [rel] : [rel, `${rel}.md`];
      for (const c of candidates) {
        const full = join(refRoot, c);
        if (existsSync(full) && statSync(full).isFile()) return readFileSync(full, "utf8");
      }
      rel = candidates[candidates.length - 1]!;
      throw new Error(`no reference "${rel}" in skill ${typeof frontmatter.name === "string" ? frontmatter.name : dirName}`);
    },
  };
}

function splitFrontmatter(text: string, path: string) {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.replace(/^﻿/, "").trimEnd() !== "---") {
    throw new SkillLoadError(path, "SKILL.md must start with a YAML frontmatter block (--- on line 1)", 1);
  }
  const close = lines.findIndex((l, i) => i > 0 && (l.trimEnd() === "---" || l.trimEnd() === "..."));
  if (close === -1) throw new SkillLoadError(path, "the frontmatter block has no closing ---", 1);
  return {
    yaml: lines.slice(1, close).join("\n"),
    yamlStartLine: 2,
    body: lines.slice(close + 1).join("\n"),
    bodyStartLine: close + 2,
  };
}

/** Best-effort map from dotted key path to its SKILL.md line, for lint messages. */
function mapKeyLines(yaml: string, startLine: number): Record<string, number> {
  const out: Record<string, number> = {};
  const stack: { indent: number; key: string }[] = [];
  yaml.split("\n").forEach((line, i) => {
    const m = /^( *)("[^"]*"|'[^']*'|[^\s#:-][^:#]*?):(\s|$)/.exec(line);
    if (!m) return;
    const indent = m[1]!.length;
    const key = m[2]!.replace(/^["']|["']$/g, "").trim();
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    stack.push({ indent, key });
    out[stack.map((s) => s.key).join(".")] ??= startLine + i;
  });
  return out;
}

function normalizeMeta(fm: Record<string, YamlValue>): HarnessKitSkillMeta | undefined {
  const metadata = fm.metadata;
  if (!isMap(metadata)) return undefined;
  const hk = metadata.harnesskit;
  if (!isMap(hk)) return undefined;
  const strings = (v: YamlValue | undefined): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : [];
  const meta: HarnessKitSkillMeta = {
    harness: typeof hk.harness === "string" ? hk.harness : "",
    phases: strings(hk.phase),
    gates: strings(hk.gates),
    guards: strings(hk.guards),
    tools: strings(hk.tools),
  };
  if (typeof hk.phase === "string") meta.phase = hk.phase;
  else if (Array.isArray(hk.phase)) meta.phase = strings(hk.phase);
  if (typeof hk.version === "string" || typeof hk.version === "number") meta.version = String(hk.version);
  // Stable key order for consumers that print or compare it.
  const { harness, phase, phases, gates, guards, tools, version } = meta;
  return JSON.parse(JSON.stringify({ harness, phase, phases, gates, guards, tools, version })) as HarnessKitSkillMeta;
}

export function isMap(v: unknown): v is Record<string, YamlValue> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function listDirs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort(cmp);
}

/** Every file under `dir`, recursive, as "/"-separated relative paths, sorted. Skips dotfiles. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort(cmp);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

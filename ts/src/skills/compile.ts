/**
 * Compile a skill pack into a host's skill directory (doc 16 §3.2, doc 14 §4.3 and §5.3).
 *
 * - `claude-code` → `.claude/skills/`; `agents` → `.agents/skills/` (Codex, Antigravity, Gemini
 *   CLI, Grok Build, Devin, Copilot). Doc 14 §4.1 lists `.agents/skills/` as native for Cursor /
 *   Grok Build, Copilot and Devin, so `cursor`, `copilot` and `devin` compile to that same
 *   directory and format: nothing extra is needed for them.
 * - Folder and `name` become `harnesskit-<name>` (doc 14 §5.3 namespacing; the folder must equal
 *   `name`).
 * - Frontmatter: `.agents/skills/` keeps only `name` and `description` so every host accepts it
 *   (doc 14 §5.3). `.claude/skills/` keeps Agent Skills spec fields and Claude Code's extensions,
 *   minus `metadata` (its nested `harnesskit` map breaks the spec's string-to-string metadata
 *   rule and no host reads it). Everything else is stripped.
 * - Copies SKILL.md, `references/`, `scripts/` and `assets/`; never `evals/`.
 * - Records every generated file with its sha256 in `.harnesskit/skills-manifest/<target>.json`.
 *   A re-run rewrites only changed files, deletes files the pack no longer produces (pruning
 *   emptied directories), leaves files it never wrote alone, and refuses to overwrite a file it
 *   did not write.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { CLAUDE_CODE_FIELDS, NAME_PREFIX, SPEC_FIELDS } from "./lint.ts";
import { listFiles } from "./pack.ts";
import type { Skill, SkillPack } from "./pack.ts";
import { stringifyYaml } from "./yaml.ts";
import type { YamlValue } from "./yaml.ts";

export type HostId = "claude-code" | "agents" | "cursor" | "copilot" | "devin";
export const HOST_IDS: readonly HostId[] = ["claude-code", "agents", "cursor", "copilot", "devin"];

interface Target {
  /** Manifest name. */
  key: string;
  /** Skills directory relative to the output root. */
  dir: string;
  /** Frontmatter keys kept, besides name and description. */
  keep: readonly string[];
}

const CLAUDE: Target = { key: "claude", dir: ".claude/skills", keep: [...SPEC_FIELDS.filter((f) => f !== "metadata"), ...CLAUDE_CODE_FIELDS] };
const AGENTS: Target = { key: "agents", dir: ".agents/skills", keep: [] };
const TARGETS: Record<HostId, Target> = { "claude-code": CLAUDE, agents: AGENTS, cursor: AGENTS, copilot: AGENTS, devin: AGENTS };

/** Skill subdirectories copied to hosts. `evals/` stays behind. */
export const COPIED_DIRS = ["references", "scripts", "assets"] as const;
export const MANIFEST_DIR = ".harnesskit/skills-manifest";

export class SkillCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillCompileError";
  }
}

interface Manifest {
  version: 1;
  generator: string;
  dir: string;
  /** Output-root-relative POSIX path → sha256 hex. */
  files: Record<string, string>;
}

interface Planned {
  content: Buffer;
  mode?: number;
}

/** The host folder name for a skill. */
export function compiledName(skill: Pick<Skill, "name">): string {
  return `${NAME_PREFIX}${skill.name}`;
}

/**
 * Compile `pack` for `host` under `outRoot`. Returns every managed path (skill files and the
 * manifest), absolute and sorted, whether or not this run had to rewrite it.
 */
export function compileForHost(pack: SkillPack, host: HostId, outRoot: string): string[] {
  const target = TARGETS[host];
  if (!target) throw new SkillCompileError(`unknown host "${String(host)}"; expected one of ${HOST_IDS.join(", ")}`);

  const blockers: string[] = pack.problems.map((p) => `${p.path}${p.line ? `:${p.line}` : ""}: ${p.message}`);
  const byName = new Map<string, Skill[]>();
  for (const s of pack.skills) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  for (const [name, list] of byName) {
    if (list.length > 1) blockers.push(`duplicate skill name "${name}" (${list.map((s) => `${s.harness}/${s.dirName}`).join(", ")})`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) blockers.push(`skill ${list[0]!.path} has an unusable name ${JSON.stringify(name)}`);
  }
  if (blockers.length) throw new SkillCompileError(`cannot compile the skill pack:\n  ${blockers.join("\n  ")}`);

  // Plan every file.
  const planned = new Map<string, Planned>();
  for (const skill of pack.skills) {
    const base = `${target.dir}/${compiledName(skill)}`;
    planned.set(`${base}/SKILL.md`, { content: Buffer.from(renderSkill(skill, target)) });
    for (const sub of COPIED_DIRS) {
      const src = join(skill.dir, sub);
      if (!existsSync(src) || !statSync(src).isDirectory()) continue;
      for (const f of listFiles(src)) {
        const full = join(src, f);
        planned.set(`${base}/${sub}/${f}`, { content: readFileSync(full), mode: statSync(full).mode & 0o777 });
      }
    }
  }

  const manifestRel = `${MANIFEST_DIR}/${target.key}.json`;
  const manifestPath = join(outRoot, ...manifestRel.split("/"));
  const old = readManifest(manifestPath);
  const abs = (rel: string) => join(outRoot, ...rel.split("/"));

  // Refuse to clobber files this compiler never wrote.
  const conflicts = [...planned]
    .filter(([rel, p]) => !(rel in old.files) && existsSync(abs(rel)) && !readFileSync(abs(rel)).equals(p.content))
    .map(([rel]) => rel);
  if (conflicts.length) {
    throw new SkillCompileError(`refusing to overwrite files HarnessKit did not generate (move or delete them first):\n  ${conflicts.join("\n  ")}`);
  }

  const files: Record<string, string> = {};
  for (const [rel, p] of [...planned].sort(([a], [b]) => cmp(a, b))) {
    const path = abs(rel);
    files[rel] = sha256(p.content);
    if (!existsSync(path) || !readFileSync(path).equals(p.content)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, p.content);
    }
    if (p.mode !== undefined && (statSync(path).mode & 0o777) !== p.mode) chmodSync(path, p.mode);
  }

  const skillsRoot = abs(target.dir);
  for (const rel of Object.keys(old.files)) {
    if (planned.has(rel) || !rel.startsWith(`${target.dir}/`)) continue;
    const path = abs(rel);
    if (existsSync(path)) unlinkSync(path);
    pruneEmpty(dirname(path), skillsRoot);
  }

  const manifest: Manifest = { version: 1, generator: "harnesskit skills compileForHost", dir: target.dir, files };
  const text = JSON.stringify(manifest, null, 2) + "\n";
  if (!existsSync(manifestPath) || readFileSync(manifestPath, "utf8") !== text) {
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, text);
  }

  return [...Object.keys(files), manifestRel].sort(cmp).map(abs);
}

function renderSkill(skill: Skill, target: Target): string {
  const fm: Record<string, YamlValue> = { name: compiledName(skill), description: skill.description };
  for (const [k, v] of Object.entries(skill.frontmatter)) {
    if (target.keep.includes(k) && k !== "name" && k !== "description") fm[k] = v;
  }
  return `---\n${stringifyYaml(fm)}---\n${skill.body}`;
}

function readManifest(path: string): Manifest {
  const empty: Manifest = { version: 1, generator: "", dir: "", files: {} };
  if (!existsSync(path)) return empty;
  let m: unknown;
  try {
    m = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new SkillCompileError(`${path} is not valid JSON; delete it to regenerate every skill`);
  }
  const files = (m as Manifest | null)?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new SkillCompileError(`${path} has no "files" map; delete it to regenerate every skill`);
  return m as Manifest;
}

/** Remove `dir` and its parents while they are empty and strictly inside `stop`. */
function pruneEmpty(dir: string, stop: string) {
  let d = dir;
  while (d.startsWith(stop + sep) && existsSync(d) && readdirSync(d).length === 0) {
    rmdirSync(d);
    d = dirname(d);
  }
}

function sha256(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

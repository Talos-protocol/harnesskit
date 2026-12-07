import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compileForHost, loadSkillPack } from "../skills/index.ts";
import type { SkillTarget } from "./specs.ts";

/**
 * How skills reach a host. `init --agent` asks the installer which files a
 * skills root (`.agents/skills/` or `.claude/skills/`) should hold for the
 * chosen harnesses, then syncs the `harnesskit-*` folders there: writes what
 * is planned, removes what is stale, and shows it all in --dry-run.
 *
 * `CompiledSkillInstaller` (the default) runs the skills compiler
 * (`compileForHost`, doc 16 §3.2) so each host gets its own form of a skill;
 * `CopySkillInstaller` copies source folders as they are.
 */
export interface SkillInstaller {
  /** Relative path inside the skills root (e.g. `harnesskit-coding-specify/SKILL.md`) → content. Folder names start with `harnesskit-`. */
  files(harnesses: string[], target: SkillTarget): Map<string, string>;
  /** Anything the user should know (e.g. the skill pack was not found). */
  notes(): string[];
}

/** Repo-root `skills/`, next to `ts/`. */
export const DEFAULT_SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "skills");

/**
 * The stand-in installer: copies `skills/<harness>/<skill>/` and
 * `skills/shared/<skill>/` (everything but `evals/`) to
 * `harnesskit-<skill>/`, and sets the SKILL.md `name` to that folder name
 * (Grok Build and Cline require them to match). The same files go to both
 * targets; the compiler may specialize them per host.
 */
export class CopySkillInstaller implements SkillInstaller {
  readonly sourceRoot: string;
  private readonly warnings = new Set<string>();

  constructor(opts: { sourceRoot?: string } = {}) {
    this.sourceRoot = opts.sourceRoot ?? DEFAULT_SKILLS_ROOT;
  }

  files(harnesses: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!isDir(this.sourceRoot)) {
      this.warnings.add(`No skill pack at ${this.sourceRoot}; skills were not installed or changed.`);
      return out;
    }
    for (const group of [...harnesses, "shared"]) {
      const dir = join(this.sourceRoot, group);
      if (!isDir(dir)) {
        if (group !== "shared") this.warnings.add(`No skills for harness ${group} in ${this.sourceRoot}.`);
        continue;
      }
      for (const name of readdirSync(dir).sort()) {
        const src = join(dir, name);
        if (!existsSync(join(src, "SKILL.md"))) continue;
        const folder = name.startsWith("harnesskit-") ? name : `harnesskit-${name}`;
        for (const file of walk(src)) {
          const rel = relative(src, file);
          if (rel === "evals" || rel.startsWith(`evals/`) || rel.startsWith(`evals\\`)) continue;
          const text = readFileSync(file, "utf8");
          out.set(join(folder, rel), rel === "SKILL.md" ? renameSkill(text, folder) : text);
        }
      }
    }
    return out;
  }

  notes(): string[] {
    return [...this.warnings];
  }
}

/** Set the frontmatter `name` to `name`. */
export function renameSkill(text: string, name: string): string {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return text;
  const fm = /^name:.*$/m.test(m[1]!) ? m[1]!.replace(/^name:.*$/m, `name: ${name}`) : `name: ${name}\n${m[1]}`;
  return `---\n${fm}\n---\n${text.slice(m[0].length)}`;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The default installer: loads the skill pack, keeps the chosen harnesses plus
 * `shared`, and compiles it for the target with `compileForHost` (Claude Code
 * gets `metadata` stripped; `.agents/skills` keeps it). Compiles into a
 * temporary directory and returns those files, so `init` keeps control of
 * what is written, removed and shown in --dry-run.
 */
export class CompiledSkillInstaller implements SkillInstaller {
  readonly sourceRoot: string;
  private readonly warnings = new Set<string>();

  constructor(opts: { sourceRoot?: string } = {}) {
    this.sourceRoot = opts.sourceRoot ?? DEFAULT_SKILLS_ROOT;
  }

  files(harnesses: string[], target: SkillTarget): Map<string, string> {
    const out = new Map<string, string>();
    if (!isDir(this.sourceRoot)) {
      this.warnings.add(`No skill pack at ${this.sourceRoot}; skills were not installed or changed.`);
      return out;
    }
    const full = loadSkillPack(this.sourceRoot);
    const keep = new Set([...harnesses, "shared"]);
    for (const h of harnesses) if (!full.skills.some((s) => s.harness === h)) this.warnings.add(`No skills for harness ${h} in ${this.sourceRoot}.`);
    const pack = { ...full, skills: full.skills.filter((s) => keep.has(s.harness)) };
    const tmp = mkdtempSync(join(tmpdir(), "hk-skills-"));
    try {
      const host = target === "claude-code" ? "claude-code" : "agents";
      const written = compileForHost(pack, host, tmp);
      const skillsDir = target === "claude-code" ? join(tmp, ".claude", "skills") : join(tmp, ".agents", "skills");
      for (const file of written) {
        const abs = file.startsWith(tmp) ? file : join(tmp, file);
        const rel = relative(skillsDir, abs);
        if (rel.startsWith("..")) continue; // the compiler's own manifest
        out.set(rel, readFileSync(abs, "utf8"));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return out;
  }

  notes(): string[] {
    return [...this.warnings];
  }
}

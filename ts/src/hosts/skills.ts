import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { SkillTarget } from "./specs.ts";

/**
 * How skills reach a host. `init --agent` asks the installer which files a
 * skills root (`.agents/skills/` or `.claude/skills/`) should hold for the
 * chosen harnesses, then syncs the `harnesskit-*` folders there: writes what
 * is planned, removes what is stale, and shows it all in --dry-run.
 *
 * INTEGRATION: the skills compiler (`ts/src/skills/`, `compileForHost(pack,
 * host, outRoot)`, doc 16 §3.2) is being built in parallel. Swap it in with
 * an installer that compiles into a temporary directory and returns those
 * files; `CopySkillInstaller` is the stand-in until it lands.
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

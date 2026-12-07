import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { canonicalize } from "../core/jcs.ts";
import type { Effort, Message, ModelAdapter, ModelRef, StepRequest, StepResult } from "../core/types.ts";
import { userMessage } from "../core/types.ts";
import type { DurableContext } from "../durable/context.ts";
import { runLoop, type Hooks, type LoopResult } from "../runtime/loop.ts";
import type { Redactor } from "../runtime/redact.ts";
import { toolSpec, type Tool } from "../runtime/tool.ts";
import { CONTAINER_WORKDIR, type Sandbox } from "../sandbox/sandbox.ts";
import { analyzeShell, writeHits, type ShellAnalysis, type ShellWrite } from "../tools/shell.ts";

export { analyzeShell, pathTarget, writeHits, type ShellAnalysis, type ShellWrite } from "../tools/shell.ts";

/** Shared building blocks for harnesses (design doc 05 README: shared anatomy). */

/**
 * Normalize a workspace-relative path as the sandbox will resolve it, so guards
 * compare the file that will actually be touched (`src/../test/a.js`, `test//a.js`
 * and `./test/a.js` are all `test/a.js`). A result starting with `../` is outside.
 */
export function workspacePath(p: string): string {
  return posix.normalize(p).replace(/^\.\//, "");
}

/* ------------------------------ guard helpers ----------------------------- */

/**
 * Hook guards see a tool call before it runs. They are a first line of
 * defence with useful error messages, not a guarantee: `analyzeShell` is a
 * best-effort parser. The guarantee is `checkProtectedUnchanged` at gate time.
 */
export type GuardOptions = {
  /** Absolute spellings of the workspace root (host path, realpath, container mount). Without roots, absolute paths are matched by suffix. */
  roots?: readonly string[];
};

/** Absolute spellings of a sandbox's root that a model might use: the host path, its realpath, and the container mount. */
export function sandboxRoots(sb: Pick<Sandbox, "root" | "driver">): string[] {
  const roots = new Set([sb.root]);
  try {
    roots.add(realpathSync(sb.root));
  } catch {
    // root may not exist yet
  }
  if (sb.driver === "container") roots.add(CONTAINER_WORKDIR);
  return [...roots];
}

/** The protected file (if any) that a tool-supplied path or a shell write target can change. Case-insensitive. */
export function protectedHit(target: ShellWrite, protectedFiles: Iterable<string>): string | undefined {
  for (const f of protectedFiles) if (writeHits(target, f)) return f;
  return undefined;
}

/** Paths whose change disables hooks or rewrites repository internals. */
export function isGitInternal(t: ShellWrite): boolean {
  const p = t.path.toLowerCase();
  if (t.scope === "workspace") return p === ".git" || p.startsWith(".git/");
  if (t.scope === "absolute" || t.scope === "relative") return /(^|\/)\.git(\/|$)/.test(p);
  return false;
}

/** Environment variables that make hook managers or git skip checks. */
const HOOK_SKIP_ENV = /^(HUSKY|HUSKY_SKIP_HOOKS|HUSKY_SKIP_INSTALL|SKIP|SKIP_[A-Z0-9_]*|PRE_COMMIT_ALLOW_NO_CONFIG|LEFTHOOK|LEFTHOOK_EXCLUDE|LEFTHOOK_SKIP|OVERCOMMIT_DISABLE|NO_VERIFY|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM)$/;

/**
 * Why a shell command bypasses checks or rewrites history, or null. Parsed,
 * not regex-matched, so `grep -n -m 1` is fine and `git commit -nm x`,
 * `git commit -m x -n`, `git -c core.hooksPath=… commit` and `HUSKY=0 …` are not.
 */
export function bypassReason(command: string | ShellAnalysis): string | null {
  const a = typeof command === "string" ? analyzeShell(command) : command;
  if (typeof command === "string" && /core\.hookspath/i.test(command)) return "it changes core.hooksPath";
  for (const { name } of a.assignments) if (HOOK_SKIP_ENV.test(name)) return `setting ${name} skips hooks or checks`;
  for (const c of a.commands) {
    if (c.args.some((x) => x === "--no-verify" || x.startsWith("--no-verify="))) return "--no-verify skips hooks";
    if (c.args.some((x) => /^core\.hookspath(=|$)/i.test(x))) return "it changes core.hooksPath";
    if (c.name === "git") {
      const r = gitBypass(c.args);
      if (r) return r;
    }
  }
  for (const w of a.writes) if (isGitInternal(w)) return `it writes ${w.path}, inside .git/`;
  return null;
}

function gitBypass(args: string[]): string | null {
  let k = 0;
  while (k < args.length && args[k]!.startsWith("-")) {
    const a = args[k]!;
    const kv = a === "-c" || a === "--config-env" ? args[k + 1] ?? "" : a.startsWith("-c") ? a.slice(2) : a.startsWith("--config-env=") ? a.slice(13) : "";
    if (/^core\.hookspath(=|$)/i.test(kv)) return "it changes core.hooksPath";
    k += ["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(a) ? 2 : 1;
  }
  const sub = args[k] ?? "";
  const rest = args.slice(k + 1);
  if (sub === "push") return "pushing is not allowed";
  if (sub === "rebase" || sub === "filter-branch" || sub === "filter-repo") return `git ${sub} rewrites history`;
  if (sub === "reset" && rest.includes("--hard")) return "git reset --hard discards work";
  if (sub === "config" && rest.some((x) => /^core\.hookspath$/i.test(x))) return "it changes core.hooksPath";
  if (rest.some((x) => x.startsWith("--force"))) return `git ${sub} --force is not allowed`;
  if (sub === "commit") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (a === "--amend") return "git commit --amend rewrites history";
      if (a.startsWith("--")) {
        if (!a.includes("=") && ["--message", "--file", "--reuse-message", "--reedit-message", "--template", "--author", "--date", "--trailer", "--fixup", "--squash", "--cleanup", "--pathspec-from-file"].includes(a)) i++;
        continue;
      }
      if (!a.startsWith("-") || a === "-") continue;
      // Short-option cluster: `-n` anywhere before a value-taking option means --no-verify (`-nm`, `-an`).
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "n") return "git commit -n skips hooks";
        if ("mFCct".includes(ch)) {
          if (j === a.length - 1) i++; // value is the next argument
          break;
        }
        if ("uS".includes(ch)) break; // optional attached value
      }
    }
  }
  return null;
}

/** Shell-write findings for a guard: the first write that hits a protected file, and the analysis. */
export function shellProtectedWrite(command: string, protectedFiles: Iterable<string>, opts: GuardOptions = {}): { write: ShellWrite; file: string } | null {
  const a = analyzeShell(command, opts);
  for (const w of a.writes) {
    const file = protectedHit(w, protectedFiles);
    if (file) return { write: w, file };
  }
  return null;
}

/* ---------------------------- git-diff backstop --------------------------- */

/**
 * The backstop behind the hook guards. Guards inspect tool calls; this
 * inspects the repository, so it holds whatever changed the files: code_edit,
 * any shell command, or an external agent editing with its own tools
 * (host-driven mode). Requires a git work tree; uses a private index and a
 * ref under `refs/harnesskit/`, never the user's index, HEAD or branches.
 */
export type ProtectedChange = { path: string; status: "modified" | "deleted" | "added" | "type_changed" };
export type ProtectedCheck = { ok: boolean; changed: ProtectedChange[] };

/**
 * Write the work tree (tracked and untracked, honoring .gitignore) as a tree
 * object via a private index. Seeded from a copy of the real index, whose stat
 * data lets `git add` skip unchanged files; the real index is never written.
 */
const WRITE_TREE = [
  `idx="$(git rev-parse --git-path harnesskit-snapshot.index)"`,
  `real="$(git rev-parse --git-path index)"`,
  `rm -f "$idx"`,
  `if [ -f "$real" ]; then cp "$real" "$idx"; elif git rev-parse -q --verify HEAD >/dev/null; then GIT_INDEX_FILE="$idx" git read-tree HEAD; else GIT_INDEX_FILE="$idx" git read-tree --empty; fi`,
  `GIT_INDEX_FILE="$idx" git add -A -- . >/dev/null`,
  `tree="$(GIT_INDEX_FILE="$idx" git write-tree)"`,
  `rm -f "$idx"`,
].join(" && ");

/**
 * Record the current work tree as a commit object (not on any branch) and pin
 * it at `refs/harnesskit/<name>`. Returns the commit id, or null when the
 * workspace is not a git work tree. Call it when the protected files are in
 * their reference state (e.g. right after the spec gate passes).
 */
export async function snapshotWorkspace(sb: Sandbox, name: string): Promise<string | null> {
  const ref = `refs/harnesskit/${name.replace(/[^\w./-]/g, "_")}`;
  const r = await sb.exec(
    `git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 3; ${WRITE_TREE} && ` +
      `parent=""; git rev-parse -q --verify HEAD >/dev/null && parent="-p HEAD"; ` +
      `c="$(git -c user.name=harnesskit -c user.email=harnesskit@localhost commit-tree "$tree" $parent -m 'harnesskit: protected-file snapshot')" && ` +
      `git update-ref ${ref} "$c" && echo "$c"`,
  );
  if (r.exit_code === 3) return null;
  if (r.exit_code !== 0) throw new Error(`snapshot failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

/**
 * The git-diff backstop: have any protected files changed since `base` (a
 * commit from `snapshotWorkspace` or the spec commit)? Compares the actual
 * work tree, so it sees edits made by any tool. Protected paths compare
 * case-insensitively.
 */
export async function checkProtectedUnchanged(sb: Sandbox, base: string, protectedFiles: Iterable<string>): Promise<ProtectedCheck> {
  const wanted = new Map([...protectedFiles].map((f) => [workspacePath(f).toLowerCase(), workspacePath(f)]));
  if (wanted.size === 0) return { ok: true, changed: [] };
  const r = await sb.exec(`${WRITE_TREE} && git diff-tree -r -z --no-renames --name-status ${shellArg(base)} "$tree"`);
  if (r.exit_code !== 0) throw new Error(`protected-file check failed: ${r.stderr || r.stdout}`);
  const fields = r.stdout.split("\0");
  const changed: ProtectedChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i]!.trim();
    const path = fields[i + 1]!;
    if (!wanted.has(path.toLowerCase())) continue;
    const status = code === "D" ? "deleted" : code === "A" ? "added" : code === "T" ? "type_changed" : "modified";
    changed.push({ path, status });
  }
  return { ok: changed.length === 0, changed };
}

/** Put protected files back exactly as they were at `base` (delete ones that did not exist there). */
export async function restoreProtected(sb: Sandbox, base: string, changes: ProtectedChange[]): Promise<void> {
  const back = changes.filter((c) => c.status !== "added").map((c) => shellArg(c.path));
  const remove = changes.filter((c) => c.status === "added").map((c) => shellArg(c.path));
  const cmds = [
    ...(back.length ? [`git restore --source=${shellArg(base)} --worktree -- ${back.join(" ")}`] : []),
    ...(remove.length ? [`rm -f -- ${remove.join(" ")}`] : []),
  ];
  if (cmds.length === 0) return;
  const r = await sb.exec(cmds.join(" && "));
  if (r.exit_code !== 0) throw new Error(`restoring protected files failed: ${r.stderr || r.stdout}`);
}

export function shellArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export type Profile = "fast" | "standard" | "elite";
export type Mode = "interactive" | "autonomous";

export type Models = { main: ModelRef; worker?: ModelRef; reviewer?: ModelRef };

export class PhaseFailed extends Error {
  readonly phase: string;
  constructor(phase: string, message: string) {
    super(`${phase}: ${message}`);
    this.name = "PhaseFailed";
    this.phase = phase;
  }
}

/** A terminal tool the model calls to hand back a phase's structured output. */
export function submitTool(name: string, description: string, schema: Record<string, unknown>, validate?: (input: any) => string | null): Tool {
  return {
    spec: toolSpec({ name, description, input_schema: { type: "object", additionalProperties: false, ...schema } }),
    terminal: true,
    async run(input) {
      const problem = validate?.(input);
      if (problem) return { content: `Not accepted: ${problem}`, is_error: true };
      return { content: "Accepted." };
    },
  };
}

export type PhaseSpec = {
  phase: string;
  model: ModelRef;
  adapter: ModelAdapter;
  system: string;
  /** First user message, or a full prior conversation to continue. */
  input: string | Message[];
  tools: Tool[];
  submit: Tool;
  maxSteps: number;
  maxOutputTokens?: number;
  effort?: Effort;
  hooks?: Hooks;
  /** Tool-output redaction (runtime/redact.ts). Default: the loop's default redactor; `false` disables. */
  redact?: Redactor | false;
};

export type PhaseResult<T> = { output: T; loop: LoopResult };

/**
 * Run one model phase to a structured submission. The phase tag is written
 * into the system prompt so recordings and scripted fixtures can tell phases apart.
 */
export async function runPhase<T>(ctx: DurableContext, p: PhaseSpec): Promise<PhaseResult<T>> {
  ctx.emit("phase.started", { phase: p.phase });
  const loop = await runPhaseLoop(ctx, p);
  ctx.emit("phase.finished", { phase: p.phase, outcome: loop.outcome, steps: loop.steps });
  if (loop.outcome !== "submitted" || !loop.submitted) {
    throw new PhaseFailed(p.phase, `ended with ${loop.outcome} without calling ${p.submit.spec.name}`);
  }
  return { output: loop.submitted.input as T, loop };
}

/**
 * The model loop of one phase attempt, without the phase.started and
 * phase.finished events around it. `runPhase` wraps it; the kernel's embedded
 * driver (kernel/drivers/embedded.ts) calls it directly, because there the
 * harness session owns the phase lifecycle.
 */
export function runPhaseLoop(ctx: DurableContext, p: PhaseSpec): Promise<LoopResult> {
  const messages = typeof p.input === "string" ? [userMessage(p.input)] : p.input;
  return runLoop(ctx, {
    model: p.model,
    adapter: p.adapter,
    system: `[phase:${p.phase}]\n${p.system}`,
    messages,
    tools: [...p.tools, p.submit],
    budgets: { max_steps: p.maxSteps },
    max_output_tokens: p.maxOutputTokens ?? 16_000,
    phase: p.phase,
    ...(p.effort ? { effort: p.effort } : {}),
    ...(p.hooks ? { hooks: p.hooks } : {}),
    ...(p.redact !== undefined ? { redact: p.redact } : {}),
  });
}

/** Continue a phase conversation with harness feedback (e.g. a failed gate). */
export function withFeedback(loop: LoopResult, feedback: string): Message[] {
  return [...loop.messages, { role: "user", parts: [{ type: "text", text: feedback }] }];
}

/**
 * Case file: externalized structured state (08 E8). Every update is a journal
 * event, so the case file can always be rebuilt from the trajectory.
 */
export class CaseFile<T extends Record<string, unknown>> {
  readonly data: T;
  private readonly ctx: DurableContext;
  private readonly path: string;

  constructor(ctx: DurableContext, path: string, initial: T) {
    this.ctx = ctx;
    this.path = path;
    this.data = initial;
  }

  set<K extends keyof T & string>(field: K, value: T[K]): void {
    this.data[field] = value;
    this.ctx.emit("case.updated", { field, value: value as unknown });
    this.flush();
  }

  flush(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(JSON.parse(canonicalize(this.data)), null, 2) + "\n");
  }
}

/**
 * Scripted adapter for multi-phase harness tests: picks the script for the
 * phase named in the system prompt, indexed by assistant turns in that request.
 * Resume-safe, like the conformance adapter.
 */
export class PhaseScriptAdapter implements ModelAdapter {
  readonly provider = "scripted";
  private readonly scripts: Record<string, Array<StepResult | ((req: StepRequest) => StepResult)>>;
  readonly seen: StepRequest[] = [];

  constructor(scripts: Record<string, Array<StepResult | ((req: StepRequest) => StepResult)>>) {
    this.scripts = scripts;
  }

  async step(req: StepRequest): Promise<StepResult> {
    this.seen.push(structuredClone(req));
    const phase = /^\[phase:([\w.-]+)\]/.exec(req.system)?.[1] ?? "main";
    const script = this.scripts[phase];
    if (!script) throw new Error(`PhaseScriptAdapter: no script for phase ${phase}`);
    const n = req.messages.filter((m) => m.role === "assistant").length;
    const entry = script[n];
    if (!entry) throw new Error(`PhaseScriptAdapter: script for ${phase} exhausted at turn ${n}`);
    return structuredClone(typeof entry === "function" ? entry(req) : entry);
  }
}

/** Build scripted model turns tersely in tests and fixtures. */
export const turn = {
  call(id: string, name: string, input: unknown, say?: string): StepResult {
    return {
      message: { role: "assistant", parts: [...(say ? [{ type: "text" as const, text: say }] : []), { type: "tool_call", id, name, input }] },
      stop: "tool_use",
      usage: { input_tokens: 100, output_tokens: 20 },
      model: "scripted:test",
    };
  },
  say(text: string): StepResult {
    return { message: { role: "assistant", parts: [{ type: "text", text }] }, stop: "end_turn", usage: { input_tokens: 100, output_tokens: 20 }, model: "scripted:test" };
  },
};

import type { ToolCallPart } from "../../core/types.ts";
import type { Guard, GuardDecision, SessionContext } from "../harness.ts";
import { globMatch, globsOverlap, hasGlob } from "./globs.ts";
import { analyzeShell, bypassReason, isGitInternal, pathTarget, protectedHit, sandboxRoots, workspacePath, type GuardOptions, type ShellWrite } from "./workspace.ts";

/**
 * Reusable pre-tool policy (doc 15 §3.1 "Guards", doc 16 §1 kernel/library).
 *
 * Every guard looks at the code tools' paths (`code_edit`, `code_create`) and
 * at the writes a best-effort parse finds in `shell_run` commands
 * (tools/shell.ts). They give the agent an immediate, precise denial; the
 * guarantee behind them is a gate or an integrity check over the actual work
 * tree (verify's `protected.unchanged`, `diff.scoped`), because an external
 * agent's own tools never pass through a guard.
 *
 * Each factory returns a kernel `Guard` with a stable `id`, the name skills
 * list in `metadata.harnesskit.guards`. Each also has a pure `check*` form
 * taking explicit `GuardOptions`, for callers without a session (tests, evals,
 * the recipes' exported guard functions).
 */

export type NamedGuard<I = any, C extends Record<string, unknown> = any, S = any> = Guard<I, C, S> & { readonly id: string };

/** Files or globs, fixed or read from the session (e.g. a set computed in a code phase). */
export type PathSet<I = any, C extends Record<string, unknown> = any, S = any> = Iterable<string> | ((s: SessionContext<I, C, S>) => Iterable<string>);

/** Allowed workspace paths: globs (`test/**`), or a predicate over the normalized path. */
export type PathRule<I = any, C extends Record<string, unknown> = any, S = any> = readonly string[] | ((path: string, s: SessionContext<I, C, S>) => boolean);

/** Wording of `protect` denials: `<path> is a <what>. <advice>` */
export type ProtectText = { what?: string; advice?: string };

/** Wording of `onlyPaths` denials, for a code-tool path and for a shell write. */
export type OnlyPathsText = { file?: (path: string) => string; shell?: (w: ShellWrite) => string };

export const BYPASS_DENIAL = "Commands that bypass hooks or checks, push, or rewrite history are not allowed";

/** The path a code tool will write, if the call is a write. */
export function codeWritePath(call: ToolCallPart): string | undefined {
  if (call.name !== "code_edit" && call.name !== "code_create") return undefined;
  const p = (call.input as { path?: unknown }).path;
  return typeof p === "string" ? p : undefined;
}

/** The command of a `shell_run` call. */
export function shellCommand(call: ToolCallPart): string | undefined {
  const c = call.name === "shell_run" ? (call.input as { command?: unknown }).command : undefined;
  return typeof c === "string" ? c : undefined;
}

/* ------------------------------- pure checks ------------------------------- */

/** Deny shell commands that skip hooks or checks, push, or rewrite history (`bypassReason`). */
export function checkNoBypass(call: ToolCallPart): GuardDecision {
  const command = shellCommand(call);
  if (command === undefined) return {};
  const bypass = bypassReason(command);
  return bypass ? { deny: `${BYPASS_DENIAL} (${bypass}).` } : {};
}

/** Deny code-tool writes inside `.git/` (shell writes there are `checkNoBypass`'s). */
export function checkNoGitInternals(call: ToolCallPart, opts: GuardOptions = {}): GuardDecision {
  const raw = codeWritePath(call);
  if (raw === undefined) return {};
  return isGitInternal(pathTarget(raw, opts)) ? { deny: `${raw} is inside .git/; repository internals are off limits.` } : {};
}

/**
 * Deny changes to protected files: exact paths (any spelling, case-insensitive,
 * including writes to a parent directory) or globs (`test/**`, `*.lock`).
 */
export function checkProtect(call: ToolCallPart, files: Iterable<string>, opts: GuardOptions = {}, text: ProtectText = {}): GuardDecision {
  const what = text.what ?? "protected file";
  const advice = text.advice ?? "Leave it unchanged.";
  const all = [...files];
  const literal = all.filter((f) => !hasGlob(f));
  const globs = all.filter(hasGlob);
  const hit = (w: ShellWrite) => protectedHit(w, literal) ?? globHit(w, globs);
  const raw = codeWritePath(call);
  if (raw !== undefined && hit(pathTarget(raw, opts))) return { deny: `${raw} is a ${what}. ${advice}` };
  const command = shellCommand(call);
  if (command !== undefined) {
    for (const w of analyzeShell(command, opts).writes) {
      const file = hit(w);
      if (file) return { deny: `This command would change the ${what} ${file} (${w.via} ${w.path}). ${advice}` };
    }
  }
  return {};
}

/**
 * Allow writes only to matching workspace paths. Code-tool paths outside the
 * workspace, above it (`../`) or inside `.git/` are denied too; shell writes
 * outside the workspace (`/tmp`) are not this guard's business.
 */
export function checkOnlyPaths(call: ToolCallPart, allow: readonly string[] | ((path: string) => boolean), opts: GuardOptions = {}, text: OnlyPathsText = {}): GuardDecision {
  const ok = typeof allow === "function" ? allow : (p: string) => allow.some((g) => globMatch(g, p));
  const where = typeof allow === "function" ? "the allowed paths" : allow.join(", ") || "nothing";
  const raw = codeWritePath(call);
  if (raw !== undefined) {
    const t = pathTarget(raw, opts);
    if (t.scope === "outside" || t.path.startsWith("../") || isGitInternal(t) || !ok(t.path)) {
      return { deny: text.file?.(workspacePath(raw)) ?? `In this phase only ${where} may be changed; ${workspacePath(raw)} is not allowed.` };
    }
  }
  const command = shellCommand(call);
  if (command !== undefined) {
    const bad = analyzeShell(command, opts).writes.find((w) => (w.scope === "workspace" || w.scope === "relative") && !ok(w.path));
    if (bad) return { deny: text.shell?.(bad) ?? `In this phase shell commands may only write ${where}; this command writes ${bad.path} (${bad.via}).` };
  }
  return {};
}

/** Does a write target touch any of these globs (case-insensitive)? Returns the glob. */
function globHit(w: ShellWrite, globs: readonly string[]): string | undefined {
  if (globs.length === 0 || w.scope === "outside") return undefined;
  const p = w.path.toLowerCase().replace(/^\.\//, "");
  if (w.scope === "workspace" && (p === "." || p === "")) return globs[0];
  let candidates = [p, ...(w.recursive ? [`${p}/**`] : [])];
  // Relative to an unknown directory, or an absolute path: some suffix of it may be in the workspace.
  if (w.scope !== "workspace") candidates = candidates.map((c) => `**/${c.replace(/^\/+/, "")}`);
  return globs.find((g) => candidates.some((c) => globsOverlap(g.toLowerCase(), c)));
}

/* --------------------------------- factories -------------------------------- */

const rootsBySandbox = new WeakMap<object, GuardOptions>();

/** Guard options for a session: the absolute spellings of its sandbox root. */
export function guardOptions(s: Pick<SessionContext, "sandbox">): GuardOptions {
  let o = rootsBySandbox.get(s.sandbox);
  if (!o) {
    o = { roots: sandboxRoots(s.sandbox) };
    rootsBySandbox.set(s.sandbox, o);
  }
  return o;
}

function named<I, C extends Record<string, unknown>, S>(id: string, g: Guard<I, C, S>): NamedGuard<I, C, S> {
  return Object.assign(g, { id });
}

/** Kernel guards with stable ids. */
export const guards = {
  /** `protect`: protected files (exact paths or globs) stay unchanged, by any route. */
  protect<I = any, C extends Record<string, unknown> = any, S = any>(files: PathSet<I, C, S>, text: ProtectText = {}): NamedGuard<I, C, S> {
    return named("protect", (call, s) => checkProtect(call, typeof files === "function" ? files(s) : files, guardOptions(s), text));
  },

  /** `only-paths`: writes only to matching workspace paths. */
  onlyPaths<I = any, C extends Record<string, unknown> = any, S = any>(allow: PathRule<I, C, S>, text: OnlyPathsText = {}): NamedGuard<I, C, S> {
    return named("only-paths", (call, s) => checkOnlyPaths(call, typeof allow === "function" ? (p) => allow(p, s) : allow, guardOptions(s), text));
  },

  /** `no-source-edits`: a read-only phase. Writes are denied except to `except` (e.g. a scratch or capsule directory). */
  noSourceEdits<I = any, C extends Record<string, unknown> = any, S = any>(opts: { except?: PathRule<I, C, S> } = {}): NamedGuard<I, C, S> {
    const except = opts.except ?? [];
    return named("no-source-edits", (call, s) =>
      checkOnlyPaths(call, typeof except === "function" ? (p) => except(p, s) : except, guardOptions(s), {
        file: (p) => `This phase is read-only; ${p} may not be changed.`,
        shell: (w) => `This phase is read-only; this command writes ${w.path} (${w.via}).`,
      }),
    );
  },

  /** `no-bypass`: no hook skipping, pushing or history rewriting from the shell. */
  noBypass<I = any, C extends Record<string, unknown> = any, S = any>(): NamedGuard<I, C, S> {
    return named("no-bypass", (call) => checkNoBypass(call));
  },

  /** `no-git-internals`: code tools may not write inside `.git/`. */
  noGitInternals<I = any, C extends Record<string, unknown> = any, S = any>(): NamedGuard<I, C, S> {
    return named("no-git-internals", (call, s) => checkNoGitInternals(call, guardOptions(s)));
  },

  /** Several guards as one, in order; the first denial wins (as the kernel applies a phase's list). */
  all<I = any, C extends Record<string, unknown> = any, S = any>(...list: Guard<I, C, S>[]): NamedGuard<I, C, S> {
    const id = `all(${list.map((g) => (g as Partial<NamedGuard>).id ?? "guard").join(",")})`;
    return named(id, async (call, s) => {
      for (const g of list) {
        const d = await g(call, s);
        if (d.deny !== undefined) return d;
      }
      return {};
    });
  },
};

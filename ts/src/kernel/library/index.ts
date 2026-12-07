/**
 * The kernel library (doc 16 §1): building blocks recipes share instead of
 * duplicating. Re-exported from kernel/index.ts; harnesses/common.ts is a
 * compatibility re-export of this module.
 *
 *   guards.*        reusable pre-tool policy with stable ids (protect, only-paths, no-source-edits, no-bypass, no-git-internals)
 *   phases.*        reusable phases (bootstrap)
 *   workspace       path normalization, the shell bypass detector, the git-diff backstop
 *   globs           path globs (match, overlap)
 *   basics          Profile, Models, PhaseFailed, the submit tool, the case file
 *   testing         PhaseScriptAdapter and `turn` for scripted runs
 */
export { CaseFile, PhaseFailed, submitTool, type Mode, type Models, type Profile } from "./basics.ts";
export { detectCommands, isTestPath, repoMap, type Commands } from "./bootstrap.ts";
export { globMatch, globsOverlap, hasGlob } from "./globs.ts";
export {
  BYPASS_DENIAL,
  checkNoBypass,
  checkNoGitInternals,
  checkOnlyPaths,
  checkProtect,
  codeWritePath,
  guardOptions,
  guards,
  shellCommand,
  type NamedGuard,
  type OnlyPathsText,
  type PathRule,
  type PathSet,
  type ProtectText,
} from "./guards.ts";
export { phases, type BootstrapOptions, type BootstrapPhase, type BootstrapResult } from "./phases.ts";
export { PhaseScriptAdapter, turn } from "./testing.ts";
export {
  analyzeShell,
  bypassReason,
  changedPaths,
  checkProtectedUnchanged,
  isGitInternal,
  pathTarget,
  protectedHit,
  restoreProtected,
  sandboxRoots,
  HARNESS_MANAGED_PATHS,
  shellArg,
  shellProtectedWrite,
  snapshotWorkspace,
  taskPathspec,
  unstageManaged,
  workspacePath,
  writeHits,
  type GuardOptions,
  type ProtectedChange,
  type ProtectedCheck,
  type ShellAnalysis,
  type ShellWrite,
} from "./workspace.ts";

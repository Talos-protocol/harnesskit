/**
 * Skill gate ids no recipe records yet (doc 16 §3.1, §3.8). Every id a skill
 * lists in `metadata.harnesskit.gates` is either recorded by its harness as a
 * `verify.result` with exactly that id, or listed here under its harness
 * (`shared` for shared skills) with a one-line reason.
 * `test/skills-gate-coverage.test.ts` keeps both sides honest: a listed id
 * that its harness records, or that no skill lists, fails the test.
 */
export const PENDING_GATES: Record<string, Record<string, string>> = {
  coding: {
    "intake.mentioned-files-exist": "The coding recipe does not yet check intake's mentioned_files against the work tree.",
    "localize.paths-exist": "The coding recipe does not yet check localization paths against the work tree.",
    "readonly.diff-empty": "The read-only guard denies edits in localize, but no diff verdict is recorded yet.",
    "review.evidence": "Review issues are not yet checked for cited evidence (file and line) before they block.",
  },
  shared: {
    "finalize.tests": "Coding's finalize fails the run on a red full suite (PhaseFailed) without recording a verdict.",
    "finalize.probes": "Coding's finalize fails the run on leftover [DEBUG-] probes (PhaseFailed) without recording a verdict.",
  },
};

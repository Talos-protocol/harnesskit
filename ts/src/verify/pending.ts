/**
 * Skill gate ids no recipe records yet (doc 16 §3.1, §3.8). Every id a skill
 * lists in `metadata.harnesskit.gates` is either recorded by its harness as a
 * `verify.result` with exactly that id, or listed here under its harness
 * (`shared` for shared skills) with a one-line reason.
 * `test/skills-gate-coverage.test.ts` keeps both sides honest: a listed id
 * that its harness records, or that no skill lists, fails the test.
 *
 * Empty: every gate id the skill packs list is recorded by its harness.
 */
export const PENDING_GATES: Record<string, Record<string, string>> = {};

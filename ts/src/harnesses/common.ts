/**
 * Compatibility module. The shared building blocks (guard helpers, the
 * git-diff backstop, the case file, PhaseFailed, profiles, the scripted test
 * adapter) live in the kernel library (kernel/library/); this path keeps
 * working for existing imports. The pre-kernel phase loop (`runPhase`,
 * `runPhaseLoop`, `withFeedback`) is gone: every recipe runs on the kernel,
 * and the embedded driver is the one place the model loop is driven.
 */
export * from "../kernel/library/index.ts";

import type { MemoryMode } from "../memory/index.ts";

/**
 * Memory mode of a run started by a recipe's `run*Agent` function (tests,
 * evals, the CLI) unless the caller names one: the run reads the repository's
 * committed notes and playbook and writes nothing, so replays and evals stay
 * deterministic. `"live"` lets the run propose notes; `"off"` ablates memory.
 * Served runs (HarnessSession over MCP) use the harness default, `"live"`.
 */
export const RECIPE_MEMORY_MODE: MemoryMode = "frozen";

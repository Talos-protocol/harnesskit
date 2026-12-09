/**
 * HarnessKit engine: deterministic code context and project memory for a workspace.
 *
 * The engine is a native process (Rust) that this package finds, starts, talks to and stops for
 * you; nothing here re-implements it. See `openWorkspace`.
 */
export { openWorkspace, withWorkspace, Workspace, CodeApi, MemoryApi, ContextApi, EvidenceApi } from "./workspace.ts";
export type { WorkspaceOptions, SearchOptions } from "./workspace.ts";
export { EngineError, ErrorCode, isEngineError } from "./errors.ts";
export { resolveEngineBinary, platformPackage } from "./binary.ts";
export type * from "./types.ts";

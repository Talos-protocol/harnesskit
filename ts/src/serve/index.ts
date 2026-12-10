/**
 * serve (doc 16 §3.9): the HarnessKit MCP server, hook evaluation and the
 * served-harness registry.
 *
 *   createMcpServer(manager)        hk_open · hk_status · hk_call_tool · hk_submit · hk_verify · hk_finish
 *   serveStdio(opts) / serveHttp()  transports (Streamable HTTP binds to 127.0.0.1 by default)
 *   preToolHook(host, stdin, opts)  `harnesskit hook pre-tool --host <id>`: the active run's guards, in the host's deny format
 *   registerHarness / harnesses     name → Harness
 */
export { ACTIVE_FILE, clearActive, findActiveRoot, readActive, writeActive, type ActiveRun } from "./active.ts";
export { CONFIG_FILE, DEFAULT_MODELS, loadServeConfig, type ServeConfig } from "./config.ts";
export { harnesses, registerHarness, type HarnessEntry, type HarnessLookup, type PreparedRun, type ResourceContext } from "./harnesses.ts";
export { LOCAL_ISSUES, multiEntry, researchEntry, triageEntry, type ServeDeps } from "./resources.ts";
export { HOOK_HOSTS, evaluatePreTool, normalizeHostCall, preToolHook, renderDecision, type HookCall, type HookDecision, type HookHost, type HookResponse, type PreToolOptions } from "./hook.ts";
export { createMcpServer, SERVER_NAME, TOOL_NAMES } from "./server.ts";
export { SessionManager, ToolError, type SessionManagerOptions } from "./sessions.ts";
export { serveHttp, serveStdio, TOKEN_ENV, type HttpHandle, type HttpServeOptions, type ServeOptions } from "./transports.ts";
export { compactStatus, delegateNext, fullView, STATUS_BUDGET_CHARS, type CompactStatus, type Delegates, type FullView } from "./views.ts";

/**
 * Errors raised by the engine client. Every failure is an `EngineError` with a stable `code`, so
 * callers branch on codes, not on message text.
 */

/** JSON-RPC and engine error codes (protocol `hk-engine/1`). */
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  Internal: -32603,
  Engine: -32001,
  NotInitialized: -32002,
  UnknownUnit: -32004,
  UnknownItem: -32005,
  /** An evidence passage, document or collection is unknown. */
  UnknownPassage: -32006,
  /** A requirement-register operation broke the register's rules (the message says which). */
  RegisterRule: -32007,
  /** Client side: the engine binary could not be found or built. */
  NotFound: -1,
  /** Client side: the engine process exited while a request was in flight. */
  Crashed: -2,
  /** Client side: the request did not complete in time. */
  Timeout: -3,
  /** Client side: the workspace was closed. */
  Closed: -4,
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export class EngineError extends Error {
  readonly code: number;
  /** The engine method that failed, when there was one. */
  readonly method: string | undefined;

  constructor(code: number, message: string, method?: string) {
    super(method ? `${method}: ${message}` : message);
    this.name = "EngineError";
    this.code = code;
    this.method = method;
  }

  /** True for bad arguments the caller can fix. */
  get isInvalidParams(): boolean {
    return this.code === ErrorCode.InvalidParams;
  }

  /** True for unknown unit, memory item or evidence passage ids. */
  get isUnknownId(): boolean {
    return this.code === ErrorCode.UnknownUnit || this.code === ErrorCode.UnknownItem || this.code === ErrorCode.UnknownPassage;
  }
}

/** True when `e` is an `EngineError`, optionally with the given code. */
export function isEngineError(e: unknown, code?: number): e is EngineError {
  return e instanceof EngineError && (code === undefined || e.code === code);
}

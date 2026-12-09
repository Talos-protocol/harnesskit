/**
 * One engine process and the JSON-RPC conversation with it (newline-delimited JSON on stdio).
 *
 * - Requests are multiplexed by id; the engine answers in order, one at a time.
 * - The process keeps Node's event loop alive only while requests are in flight, so an idle
 *   workspace never stops a script from exiting.
 * - If the process dies, every pending request fails with `ErrorCode.Crashed` (with the tail of
 *   its stderr), and the next request starts a fresh process and re-initializes it.
 * - After `idleMs` without requests the process is stopped (it reopens its persisted state on
 *   the next request), so tools that open many workspaces never accumulate engine processes.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { EngineError, ErrorCode } from "./errors.ts";

type Pending = {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout | undefined;
};

export type TransportOptions = {
  bin: string;
  /** Arguments after the binary (`serve --root …`). */
  args: string[];
  /** Sent as `initialize` params whenever a process starts. */
  init: Record<string, unknown>;
  /** Per-request timeout in ms (0: none). */
  timeoutMs: number;
  /** Stop the process after this many ms without requests (0: never). */
  idleMs?: number;
  env?: NodeJS.ProcessEnv;
};

const STDERR_TAIL = 4000;

export class EngineTransport {
  private child: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<void> | undefined;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private stderr = "";
  private closed = false;
  private idleTimer: NodeJS.Timeout | undefined;
  /** Result of the last `initialize`. */
  info: Record<string, unknown> | undefined;
  /** Processes started so far (1 unless the engine crashed and was restarted). */
  starts = 0;

  private readonly opts: TransportOptions;

  constructor(opts: TransportOptions) {
    this.opts = opts;
  }

  private setActive(active: boolean): void {
    const c = this.child;
    if (!c) return;
    for (const h of [c, c.stdin, c.stdout, c.stderr] as Array<{ ref?: () => void; unref?: () => void }>) {
      if (active) h.ref?.();
      else h.unref?.();
    }
  }

  private start(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolveStart, rejectStart) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.opts.bin, this.opts.args, { env: this.opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        this.starting = undefined;
        rejectStart(new EngineError(ErrorCode.NotFound, `cannot start ${this.opts.bin}: ${(e as Error).message}`));
        return;
      }
      this.child = child;
      this.starts += 1;
      this.stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        this.stderr = (this.stderr + d).slice(-STDERR_TAIL);
      });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => this.onLine(line));
      // Only the current process's exit matters (an idle-stopped one may exit after its successor starts).
      child.on("error", (e) => {
        if (this.child === child) this.onExit(`failed: ${e.message}`);
      });
      child.on("exit", (code, signal) => {
        if (this.child === child) this.onExit(signal ? `killed by ${signal}` : `exited with ${code}`);
      });
      child.stdin.on("error", () => {
        /* reported through exit */
      });
      this.send("initialize", this.opts.init, this.opts.timeoutMs)
        .then((info) => {
          this.info = info as Record<string, unknown>;
          resolveStart();
        })
        .catch((e: unknown) => {
          this.starting = undefined;
          this.kill();
          rejectStart(e);
        });
    });
    return this.starting;
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: { id?: unknown; result?: unknown; error?: { code: number; message: string } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (this.pending.size === 0) {
      this.setActive(false);
      this.armIdle();
    }
    if (msg.error) p.reject(new EngineError(msg.error.code, msg.error.message, p.method));
    else p.resolve(msg.result);
  }

  private armIdle(): void {
    const ms = this.opts.idleMs ?? 0;
    if (ms <= 0 || this.closed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      const c = this.child;
      if (!c || this.pending.size > 0) return;
      // A quiet stop: the next request starts a fresh process.
      this.child = undefined;
      this.starting = undefined;
      c.stdin.end();
      setTimeout(() => {
        if (c.exitCode === null) c.kill("SIGKILL");
      }, 2000).unref();
    }, ms);
    this.idleTimer.unref();
  }

  private onExit(how: string): void {
    if (!this.child) return;
    this.child = undefined;
    this.starting = undefined;
    const tail = this.stderr.trim();
    const err = (method: string) =>
      new EngineError(ErrorCode.Crashed, `the engine process ${how}${tail ? `; stderr: ${tail}` : ""}`, method);
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(this.closed ? new EngineError(ErrorCode.Closed, "workspace closed", p.method) : err(p.method));
    }
    this.pending.clear();
  }

  private send(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new EngineError(ErrorCode.Crashed, "the engine process is not running", method));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new EngineError(ErrorCode.Timeout, `no answer within ${timeoutMs} ms`, method));
              // The engine answers in order; a late answer would be misattributed, so restart it.
              this.kill();
            }, timeoutMs)
          : undefined;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
      }
      this.pending.set(id, { method, resolve, reject, timer });
      this.setActive(true);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} })}\n`);
    });
  }

  /** Call a method, starting (or restarting) the engine process when needed. */
  async request<T>(method: string, params?: unknown, timeoutMs = this.opts.timeoutMs): Promise<T> {
    if (this.closed) throw new EngineError(ErrorCode.Closed, "workspace closed", method);
    await this.start();
    return (await this.send(method, params, timeoutMs)) as T;
  }

  private kill(): void {
    const c = this.child;
    if (c && c.exitCode === null) c.kill("SIGKILL");
  }

  /** Ask the engine to shut down and wait for it (killing it after `graceMs`). */
  async close(graceMs = 2000): Promise<void> {
    if (this.closed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const c = this.child;
    if (!c) {
      this.closed = true;
      return;
    }
    const exited = new Promise<void>((r) => c.once("exit", () => r()));
    try {
      await Promise.race([this.send("shutdown", {}, graceMs), exited]);
    } catch {
      /* fall through to the kill below */
    }
    this.closed = true;
    c.stdin.end();
    const timer = setTimeout(() => this.kill(), graceMs);
    await exited;
    clearTimeout(timer);
  }

  /** Process id of the running engine (for diagnostics). */
  get pid(): number | undefined {
    return this.child?.pid;
  }
}

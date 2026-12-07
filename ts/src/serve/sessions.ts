import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HarnessSession, RequestConflict, validatePayload, type SubmitResult, type VerifyReport } from "../kernel/index.ts";
import type { Redactor } from "../runtime/redact.ts";
import { clearActive, writeActive } from "./active.ts";
import { harnesses as defaultHarnesses, type HarnessEntry, type HarnessLookup } from "./harnesses.ts";
import { compactStatus, fullView, type CompactStatus, type FullView } from "./views.ts";

/** A tool execution error for the host model: the message says what to do next. */
export class ToolError extends Error {
  readonly data: unknown;
  constructor(message: string, data?: unknown) {
    super(message);
    this.name = "ToolError";
    this.data = data;
  }
}

export type SessionManagerOptions = {
  /** The repository (worktree) this server serves. Runs live in `<root>/.harness/runs/<run_id>/`. */
  root: string;
  harnesses?: HarnessLookup;
  /** Passed to HarnessSession.open. Default: redact secrets from the host environment. */
  redaction?: Redactor | false;
};

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The serve package's run table. It keeps nothing that matters in memory: a
 * run is its journal, so a run id not in the cache is reopened from disk
 * (doc 15 §5.3), which is how a restarted server, or a second one, picks up
 * a run. Sessions serialize their own requests.
 */
export class SessionManager {
  readonly root: string;
  private readonly registry: HarnessLookup;
  private readonly redaction: Redactor | false | undefined;
  private readonly open = new Map<string, Promise<HarnessSession>>();

  constructor(opts: SessionManagerOptions) {
    this.root = resolve(opts.root);
    this.registry = opts.harnesses ?? defaultHarnesses;
    this.redaction = opts.redaction;
  }

  harnessNames(): string[] {
    return this.registry.names();
  }

  entry(name: string): HarnessEntry {
    const e = this.registry.get(name);
    if (!e) throw new ToolError(`Unknown harness "${name}". Registered: ${this.registry.names().join(", ") || "none"}. Call hk_open with one of those names.`);
    return e;
  }

  /** hk_open: start a run, or resume it when `runId` names an existing one. */
  async start(harness: string, input: unknown, runId?: string): Promise<{ session: HarnessSession; resumed: boolean }> {
    const entry = this.entry(harness);
    if (runId !== undefined) checkRunId(runId);
    const existing = runId !== undefined ? this.saved(runId) : undefined;
    if (existing) {
      if (existing.harness !== harness) throw new ToolError(`Run "${runId}" belongs to harness ${existing.harness}, not ${harness}. Call hk_open with harness "${existing.harness}", or pick a new run_id.`);
      const session = await this.get(runId!);
      this.sync(session);
      return { session, resumed: true };
    }
    const problem = validatePayload(entry.input, input, "input");
    if (problem) throw new ToolError(`Invalid input for harness ${harness}: ${problem}. Expected: ${JSON.stringify(entry.input)}`);
    let id = runId ?? entry.harness.spec.runId?.(input, this.root);
    // The harness's default id resumes the same task; once that run has ended, a new open starts a fresh run.
    if (id === undefined || (runId === undefined && this.saved(id) && !(await this.get(id)).active)) id = `${harness}-${randomUUID().slice(0, 12)}`;
    checkRunId(id);
    const resumed = this.saved(id) !== undefined;
    const pending = this.wrap(HarnessSession.open(entry.harness, { repo: this.root, input, runId: id, driver: "service", ...this.redactionOpt() }));
    this.open.set(id, pending);
    const session = await pending.catch((err) => {
      this.open.delete(id!);
      throw err;
    });
    this.sync(session);
    return { session, resumed };
  }

  /** The session for a run id: cached, or reopened from its run dir. */
  get(runId: string): Promise<HarnessSession> {
    checkRunId(runId);
    const cached = this.open.get(runId);
    if (cached) return cached;
    const saved = this.saved(runId);
    if (!saved) return Promise.reject(new ToolError(`Unknown run_id "${runId}": no run with that id in ${join(this.root, ".harness", "runs")}. Call hk_open to start a run (its run_id is also in .harness/active.json).`));
    const entry = this.entry(saved.harness);
    const pending = this.wrap(HarnessSession.open(entry.harness, { repo: this.root, runId, ...this.redactionOpt() }));
    this.open.set(runId, pending);
    pending.catch(() => this.open.delete(runId));
    return pending;
  }

  async status(runId: string, detail: "compact" | "full" = "compact"): Promise<CompactStatus | FullView> {
    const s = await this.get(runId);
    return detail === "full" ? fullView(s) : compactStatus(s);
  }

  async callTool(runId: string, tool: string, args: unknown, requestId: string): Promise<{ content: string; is_error: boolean }> {
    const s = await this.get(runId);
    return this.req(requestId, () => s.callTool(tool, args ?? {}, { requestId }));
  }

  async submit(runId: string, payload: unknown, requestId: string): Promise<SubmitResult> {
    const s = await this.get(runId);
    const r = await this.req(requestId, () => s.submit(payload, { requestId }));
    this.sync(s);
    return r;
  }

  async verify(runId: string, requestId?: string): Promise<VerifyReport> {
    const s = await this.get(runId);
    return this.req(requestId ?? `verify-${randomUUID()}`, () => s.verify(requestId !== undefined ? { requestId } : {}));
  }

  async finish(runId: string, requestId: string, reason?: string) {
    const s = await this.get(runId);
    const out = await this.req(requestId, () => s.finish({ requestId, ...(reason !== undefined ? { reason } : {}) }));
    this.sync(s);
    return out;
  }

  /** Keep `.harness/active.json` in step with the run: the current phase while active, absent once it ended. */
  sync(s: HarnessSession): void {
    const st = s.status();
    if (st.state !== "active") return clearActive(this.root, s.runId);
    writeActive(this.root, { run_id: s.runId, harness: st.harness, phase: st.phase, label: st.label, attempt: st.attempt, state: st.state });
  }

  private saved(runId: string): { harness: string } | undefined {
    const path = join(this.root, ".harness", "runs", runId, "session.json");
    if (!existsSync(path)) return undefined;
    try {
      const f = JSON.parse(readFileSync(path, "utf8")) as { harness?: unknown };
      return typeof f.harness === "string" ? { harness: f.harness } : undefined;
    } catch {
      return undefined;
    }
  }

  private redactionOpt(): { redaction?: Redactor | false } {
    return this.redaction === undefined ? {} : { redaction: this.redaction };
  }

  /** Kernel errors become tool errors that name the fix. */
  private async req<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    if (typeof requestId !== "string" || requestId.trim() === "") throw new ToolError("request_id is required: pass a new unique string for every request, and the same one only to retry it.");
    return this.wrap(fn());
  }

  private async wrap<T>(p: Promise<T>): Promise<T> {
    try {
      return await p;
    } catch (err) {
      if (err instanceof RequestConflict) {
        throw new ToolError(`request_id ${err.requestId} was already used for a different request. Use a new unique request_id for every new request; reuse one only to retry exactly the same request.`);
      }
      if (err instanceof ToolError) throw err;
      throw new ToolError(`${err instanceof Error ? err.message : String(err)}. Call hk_status(run_id) to see where the run stands.`);
    }
  }
}

function checkRunId(runId: string): void {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new ToolError(`Invalid run_id ${JSON.stringify(runId)}: use letters, digits, ".", "_" and "-" (max 128), as returned by hk_open.`);
}

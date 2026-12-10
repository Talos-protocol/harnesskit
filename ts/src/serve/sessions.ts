import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HarnessSession, RequestConflict, validatePayload, type SubmitResult, type VerifyReport } from "../kernel/index.ts";
import { createRedactor, identityRedactor, redactDeep, type Redactor } from "../runtime/redact.ts";
import { clearActive, writeActive } from "./active.ts";
import { loadServeConfig, type ServeConfig } from "./config.ts";
import { harnesses as defaultHarnesses, type HarnessEntry, type HarnessLookup, type PreparedRun } from "./harnesses.ts";
import { compactStatus, fullView, type CompactStatus, type Delegates, type FullView } from "./views.ts";
import { DELEGATE_HOSTS, DELEGATE_ROLES, delegateName, delegatePath } from "../hosts/delegates.ts";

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
  /**
   * Redacts what sessions journal and what the server returns. Default:
   * secrets from the host environment and from `env`. `false` disables it.
   */
  redaction?: Redactor | false;
  /** Where resource factories read keys and settings. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Settings for resource factories. Default: `<root>/harnesskit.json`, read on each open. */
  config?: ServeConfig;
};

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The serve package's run table. It keeps nothing that matters in memory: a
 * run is its journal, so a run id not in the cache is reopened from disk
 * (doc 15 §5.3), which is how a restarted server, or a second one, picks up
 * a run. Live resources (a tracker, a source provider, model adapters) are
 * rebuilt by the entry's factory on every open. Sessions serialize their own
 * requests.
 */
export class SessionManager {
  readonly root: string;
  /** The redactor applied to inputs, journaled results and MCP responses. */
  readonly redact: Redactor;
  private readonly registry: HarnessLookup;
  private readonly redaction: Redactor | false;
  private readonly env: Record<string, string | undefined>;
  private readonly config: ServeConfig | undefined;
  private readonly open = new Map<string, Promise<HarnessSession>>();
  private readonly notes = new Map<string, string[]>();

  constructor(opts: SessionManagerOptions) {
    this.root = resolve(opts.root);
    this.registry = opts.harnesses ?? defaultHarnesses;
    this.env = opts.env ?? process.env;
    this.config = opts.config;
    // Keys the factories read from `env` are secrets too, even when `env` is not process.env.
    this.redaction = opts.redaction ?? createRedactor({ env: { ...process.env, ...this.env } });
    this.redact = this.redaction === false ? identityRedactor : this.redaction;
  }

  harnessNames(): string[] {
    return this.registry.names();
  }

  entry(name: string): HarnessEntry {
    const e = this.registry.get(name);
    if (!e) throw new ToolError(`Unknown harness "${name}". Registered: ${this.registry.names().join(", ") || "none"}. Call hk_open with one of those names.`);
    return e;
  }

  /** Notes from the run's resource factory: which providers were chosen, and why. */
  notesFor(runId: string): string[] {
    return this.notes.get(runId) ?? [];
  }

  /** hk_open: start a run, or resume it when `runId` names an existing one. */
  async start(harness: string, input: unknown, runId?: string): Promise<{ session: HarnessSession; resumed: boolean; notes: string[] }> {
    const entry = this.entry(harness);
    if (runId !== undefined) checkRunId(runId);
    const existing = runId !== undefined ? this.saved(runId) : undefined;
    if (existing) {
      if (existing.harness !== harness) throw new ToolError(`Run "${runId}" belongs to harness ${existing.harness}, not ${harness}. Call hk_open with harness "${existing.harness}", or pick a new run_id.`);
      const session = await this.get(runId!);
      this.sync(session);
      return { session, resumed: true, notes: this.notesFor(runId!) };
    }
    const problem = validatePayload(entry.input, input, "input");
    if (problem) throw new ToolError(`Invalid input for harness ${harness}: ${problem}. Expected: ${JSON.stringify(entry.input)}`);
    const prepared = await this.prepare(harness, entry, input, false);
    // The stored input is redacted: an issue body or a goal must not carry a key into session.json.
    const runInput = redactDeep(prepared.input ?? input, this.redact);
    let id = runId ?? entry.harness.spec.runId?.(runInput, this.root);
    // The harness's default id resumes the same task; once that run has ended, a new open starts a fresh run.
    if (id !== undefined && runId === undefined && this.saved(id)) {
      const current = await this.get(id);
      if (current.active) {
        this.sync(current);
        return { session: current, resumed: true, notes: this.notesFor(id) };
      }
      id = undefined;
    }
    id ??= `${harness}-${randomUUID().slice(0, 12)}`;
    checkRunId(id);
    const resumed = this.saved(id) !== undefined;
    const pending = this.wrap(this.openSession(entry, { input: runInput, runId: id, driver: "service" }, prepared));
    this.open.set(id, pending);
    const session = await pending.catch((err) => {
      this.open.delete(id!);
      throw err;
    });
    this.sync(session);
    return { session, resumed, notes: this.notesFor(id) };
  }

  /** The session for a run id: cached, or reopened from its run dir (its resources rebuilt from the stored input). */
  get(runId: string): Promise<HarnessSession> {
    checkRunId(runId);
    const cached = this.open.get(runId);
    if (cached) return cached;
    const saved = this.saved(runId);
    if (!saved) return Promise.reject(new ToolError(`Unknown run_id "${runId}": no run with that id in ${join(this.root, ".harness", "runs")}. Call hk_open to start a run (its run_id is also in .harness/active.json).`));
    const entry = this.entry(saved.harness);
    const pending = this.wrap(this.prepare(saved.harness, entry, saved.input, true).then((prepared) => this.openSession(entry, { runId }, prepared)));
    this.open.set(runId, pending);
    pending.catch(() => this.open.delete(runId));
    return pending;
  }

  async status(runId: string, detail: "compact" | "full" = "compact"): Promise<CompactStatus | FullView> {
    const s = await this.get(runId);
    return detail === "full" ? fullView(s, this.delegates()) : compactStatus(s, this.delegates());
  }

  /**
   * The host subagents installed for smaller-model phases: role → subagent name, for each
   * `.claude/agents/harnesskit-<role>.md` or `.agents/agents/harnesskit-<role>.md` in the root (written by `harnesskit init`). Read on each
   * call, so installing or removing one takes effect without restarting the server.
   */
  delegates(): Delegates {
    const out: Delegates = {};
    for (const role of DELEGATE_ROLES) if (DELEGATE_HOSTS.some((h) => existsSync(join(this.root, delegatePath(role, h))))) out[role] = delegateName(role);
    return out;
  }

  async callTool(runId: string, tool: string, args: unknown, requestId: string): Promise<{ content: string; is_error: boolean }> {
    const s = await this.get(runId);
    // Tool inputs are journaled: a key the host pastes into args never reaches the journal.
    return this.req(requestId, () => s.callTool(tool, redactDeep(args ?? {}, this.redact), { requestId }));
  }

  async submit(runId: string, payload: unknown, requestId: string): Promise<SubmitResult> {
    const s = await this.get(runId);
    const r = await this.req(requestId, () => s.submit(redactDeep(payload, this.redact), { requestId }));
    this.sync(s);
    return r;
  }

  async verify(runId: string, requestId?: string): Promise<VerifyReport> {
    const s = await this.get(runId);
    return this.req(requestId ?? `verify-${randomUUID()}`, () => s.verify(requestId !== undefined ? { requestId } : {}));
  }

  async finish(runId: string, requestId: string, reason?: string) {
    const s = await this.get(runId);
    const out = await this.req(requestId, () => s.finish({ requestId, ...(reason !== undefined ? { reason: this.redact(reason) } : {}) }));
    this.sync(s);
    return out;
  }

  /** Keep `.harness/active.json` in step with the run: the current phase while active, absent once it ended. */
  sync(s: HarnessSession): void {
    const st = s.status();
    if (st.state !== "active") return clearActive(this.root, s.runId);
    writeActive(this.root, { run_id: s.runId, harness: st.harness, phase: st.phase, label: st.label, attempt: st.attempt, state: st.state });
  }

  /** The served entry name and stored input of a run on disk. session.json names the kernel harness ("bug-triage"); map it back to the entry ("triage"). */
  private saved(runId: string): { harness: string; input: unknown } | undefined {
    const path = join(this.root, ".harness", "runs", runId, "session.json");
    if (!existsSync(path)) return undefined;
    try {
      const f = JSON.parse(readFileSync(path, "utf8")) as { harness?: unknown; input?: unknown };
      if (typeof f.harness !== "string") return undefined;
      const kernel = f.harness;
      const name = this.registry.get(kernel) ? kernel : this.registry.names().find((n) => this.registry.get(n)!.harness.spec.name === kernel);
      return { harness: name ?? kernel, input: f.input };
    } catch {
      return undefined;
    }
  }

  /** Run the entry's resource factory. Its errors name the fix, so they reach the host as they are (redacted). */
  private async prepare(name: string, entry: HarnessEntry, input: unknown, resumed: boolean): Promise<PreparedRun> {
    if (!entry.resources) return {};
    const config = this.config ?? loadServeConfig(this.root).config;
    try {
      const prepared = await entry.resources({ root: this.root, env: this.env, config, input, resumed });
      return { ...prepared, ...(prepared.notes ? { notes: prepared.notes.map((n) => this.redact(n)) } : {}) };
    } catch (err) {
      throw new ToolError(this.redact(`Cannot ${resumed ? "resume" : "start"} ${name}: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  private async openSession(entry: HarnessEntry, opts: { input?: unknown; runId: string; driver?: "service" }, prepared: PreparedRun): Promise<HarnessSession> {
    const s = await HarnessSession.open(entry.harness, {
      repo: this.root,
      ...opts,
      redaction: this.redaction,
      ...(prepared.resources ? { resources: prepared.resources } : {}),
    });
    prepared.ready?.(s);
    if (prepared.notes?.length) this.notes.set(s.runId, prepared.notes);
    return s;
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
      throw new ToolError(this.redact(`${err instanceof Error ? err.message : String(err)}. Call hk_status(run_id) to see where the run stands.`));
    }
  }
}

function checkRunId(runId: string): void {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new ToolError(`Invalid run_id ${JSON.stringify(runId)}: use letters, digits, ".", "_" and "-" (max 128), as returned by hk_open.`);
}

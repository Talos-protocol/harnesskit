import { canonicalize, hash } from "../core/jcs.ts";
import { SPEC_VERSION, type Effect, type Event, type EventType } from "../core/types.ts";
import type { JournalStore } from "./journal.ts";

/** Simulated process death (tests and crash-injection conformance). */
export class Crash extends Error {
  constructor() {
    super("simulated crash");
    this.name = "Crash";
  }
}

/** A non-idempotent external effect may or may not have happened; a human must confirm. */
export class UnknownOutcome extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`unknown outcome for activity ${key}`);
    this.key = key;
    this.name = "UnknownOutcome";
  }
}

/** Orchestration code diverged from the journal it is replaying. */
export class NondeterminismError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NondeterminismError";
  }
}

export class ActivityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActivityError";
  }
}

export type ActivityOptions<T> = {
  effect: Effect;
  /** For `external` effects: check whether the effect already happened (design doc 12 §4). */
  reconcile?: (key: string) => Promise<T | undefined>;
};

export type DurableOptions = {
  runId: string;
  /** Wall clock for `ts` only; never used for control flow. */
  clock?: () => string;
  /** Throw `Crash` after this many new journal appends (crash injection). */
  crashAfterAppends?: number;
};

/**
 * Durable execution by positional replay (design doc 12 §1).
 *
 * Every event the orchestration emits is compared with the journal at the same
 * position. While the journal has entries, emits must match them exactly
 * (determinism check) and are not re-written; activity results are read back
 * instead of re-executed. Once past the end, execution is live and appends.
 */
export class DurableContext {
  readonly runId: string;
  private readonly recorded: Event[];
  private cursor = 0;
  private nextSeq: number;
  private activityIndex = 0;
  private appends = 0;
  private readonly clock: () => string;
  private readonly store: JournalStore;
  private readonly opts: DurableOptions;

  constructor(store: JournalStore, opts: DurableOptions) {
    this.store = store;
    this.opts = opts;
    this.runId = opts.runId;
    this.recorded = store.load();
    this.nextSeq = this.recorded.length;
    this.clock = opts.clock ?? (() => new Date().toISOString());
  }

  /** True while re-executing over recorded history. */
  get replaying(): boolean {
    return this.cursor < this.recorded.length;
  }

  get resumed(): boolean {
    return this.recorded.length > 0;
  }

  emit(type: EventType, data: Record<string, unknown>): Event {
    if (this.cursor < this.recorded.length) {
      const rec = this.recorded[this.cursor]!;
      if (rec.type !== type || canonicalize(rec.data) !== canonicalize(data)) {
        throw new NondeterminismError(
          `replay mismatch at seq ${rec.seq}: journal has ${rec.type} ${canonicalize(rec.data).slice(0, 200)}, code emitted ${type} ${canonicalize(data).slice(0, 200)}`,
        );
      }
      this.cursor++;
      return rec;
    }
    const event: Event = { v: SPEC_VERSION, run_id: this.runId, seq: this.nextSeq++, ts: this.clock(), type, data };
    this.store.append(event);
    this.appends++;
    if (this.opts.crashAfterAppends !== undefined && this.appends >= this.opts.crashAfterAppends) throw new Crash();
    return event;
  }

  /**
   * Run a side-effecting step exactly once with respect to the journal.
   * `fn` receives the idempotency key `<run_id>:<index>`.
   */
  async activity<T>(name: string, input: unknown, fn: (key: string) => Promise<T>, opts: ActivityOptions<T>): Promise<T> {
    const key = `${this.runId}:${this.activityIndex++}`;
    const startedWasRecorded = this.cursor < this.recorded.length;
    this.emit("activity.started", { name, key, input_hash: hash(input), effect: opts.effect });

    if (this.cursor < this.recorded.length) {
      const rec = this.recorded[this.cursor]!;
      if (rec.type === "activity.completed" && rec.data["key"] === key) {
        this.cursor++;
        return rec.data["result"] as T;
      }
      if (rec.type === "activity.failed" && rec.data["key"] === key) {
        this.cursor++;
        throw new ActivityError(String(rec.data["error"]));
      }
      throw new NondeterminismError(`expected completion of ${key} at seq ${rec.seq}, found ${rec.type}`);
    }

    // Started was journaled but never completed: the process died mid-activity.
    if (startedWasRecorded && opts.effect === "external") {
      if (!opts.reconcile) {
        this.emit("run.suspended", { reason: "unknown_outcome", key, name });
        throw new UnknownOutcome(key);
      }
      const prior = await opts.reconcile(key);
      if (prior !== undefined) {
        this.emit("activity.completed", { key, result: prior, reconciled: true });
        return prior;
      }
    }

    let result: T;
    try {
      result = await fn(key);
    } catch (err) {
      if (err instanceof Crash) throw err;
      this.emit("activity.failed", { key, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    this.emit("activity.completed", { key, result: result as unknown });
    return result;
  }

  /** Journaled clock for orchestration code (never read the wall clock directly). */
  now(): Promise<string> {
    return this.activity("clock.now", null, async () => new Date().toISOString(), { effect: "pure" });
  }
}

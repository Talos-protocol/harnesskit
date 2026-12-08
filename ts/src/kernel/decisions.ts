import type { DurableContext } from "../durable/context.ts";

/**
 * Decision points (lab: loop v2). The places where a run makes a small,
 * bounded choice that is not the task itself: nudge the model to finish,
 * retry a failed check in the same conversation or accept it, start a fresh
 * attempt or stop. Each point has a typed observation and a typed decision.
 *
 * A `Decider` answers them. The default is rules (`RuleDecider`); a learned
 * System 1 classifier, a small model behind an HTTP endpoint, or an LLM can
 * implement the same interface later without touching the loop or recipes.
 *
 * Every decision is a journaled activity (`decide.<point>`): replay reads the
 * recorded choice, and the journal holds (observation, decider, choice) rows
 * that, joined with the run's graded outcome, are training data for a learned
 * decider.
 */

/** After a model step whose tool calls ran, when the phase has not been submitted. */
export type StepObservation = {
  phase: string;
  /** 1-based number of the step that just finished. */
  step: number;
  maxSteps: number;
  /** Tool calls so far in this loop, by name. */
  calls: Record<string, number>;
  /** Failed tool calls so far in this loop. */
  errors: number;
};
export type StepDecision = { action: "continue" } | { action: "nudge"; text: string };

/** A gate failed on a submission. */
export type GateObservation = {
  phase: string;
  gate: string;
  attempt: number;
  maxAttempts: number;
  /** What the gate reported (e.g. `kind: "non_answer"`). */
  evidence: Record<string, unknown>;
};
/** `retry`: send the gate's feedback in the same conversation (the old behaviour). `accept`: take the submission as it is. */
export type GateDecision = { action: "retry" } | { action: "accept"; reason: string };

/** A phase entry was accepted; should the recipe run another, independent attempt? */
export type AttemptObservation = {
  phase: string;
  /** Attempts (fresh conversations) so far, including this one. */
  attempts: number;
  confidence: number | null;
  /** Checks on the answer that failed (e.g. quotes that did not verify). */
  failedChecks: number;
  /** The answer is a refusal or a "not found" form. */
  nonAnswer: boolean;
};
export type AttemptDecision = { action: "stop" } | { action: "fresh_attempt"; reason: string };

export type DecisionPoints = {
  step: [StepObservation, StepDecision];
  gate: [GateObservation, GateDecision];
  attempt: [AttemptObservation, AttemptDecision];
};
export type DecisionPoint = keyof DecisionPoints;

export interface Decider {
  /** Recorded with each decision, e.g. `rules@1` or `kev-4b@<sha>`. */
  readonly id: string;
  /** Points this decider does not answer keep the kernel's default behaviour. */
  decide?<P extends DecisionPoint>(point: P, obs: DecisionPoints[P][0]): DecisionPoints[P][1] | undefined | Promise<DecisionPoints[P][1] | undefined>;
}

/** Ask the decider, journaled. Undefined when it has no answer for this point (callers fall back to the default). */
export async function decide<P extends DecisionPoint>(ctx: DurableContext, decider: Decider | undefined, point: P, obs: DecisionPoints[P][0]): Promise<DecisionPoints[P][1] | undefined> {
  if (!decider?.decide) return undefined;
  const out = await ctx.activity<{ decision: DecisionPoints[P][1] | null }>(
    `decide.${point}`,
    { decider: decider.id, obs },
    async () => ({ decision: (await decider.decide!(point, obs)) ?? null }),
    { effect: "pure" },
  );
  return out.decision ?? undefined;
}

export type RuleOptions = {
  /** Steps (1-based) after which the model is reminded to finish if it can. */
  nudgeAt?: number[];
  nudgeText?: (o: StepObservation) => string;
  /** Gate evidence kinds that earn one same-conversation retry; every other failure is accepted. Default: none. */
  retryKinds?: string[];
  /** Same-conversation retries per phase entry. Default 1. */
  maxRetries?: number;
  /** Gate evidence kinds that are never accepted: retried until the phase's attempts run out (then the run fails). */
  neverAccept?: string[];
  /** Fresh attempts: start another when confidence is below this, a check failed, or the answer is a non-answer. */
  freshAttempt?: { maxAttempts: number; minConfidence: number };
};

/** The rule-based decider: the lab's loop v2 policy, as data. */
export class RuleDecider implements Decider {
  readonly id: string;
  private readonly o: RuleOptions;
  constructor(opts: RuleOptions, id = "rules@1") {
    this.o = opts;
    this.id = id;
  }

  decide<P extends DecisionPoint>(point: P, obs: DecisionPoints[P][0]): DecisionPoints[P][1] | undefined {
    const o = this.o;
    if (point === "step") {
      const s = obs as StepObservation;
      if (!o.nudgeAt?.includes(s.step)) return undefined;
      return { action: "nudge", text: o.nudgeText?.(s) ?? `[harness] ${s.step} steps used. If what you have already settles it, submit now; otherwise continue.` } as DecisionPoints[P][1];
    }
    if (point === "gate") {
      const g = obs as GateObservation;
      const kind = String(g.evidence["kind"] ?? "");
      if ((o.neverAccept ?? []).includes(kind)) return { action: "retry" } as DecisionPoints[P][1];
      const retry = (o.retryKinds ?? []).includes(kind) && g.attempt <= (o.maxRetries ?? 1) && g.attempt < g.maxAttempts;
      return (retry ? { action: "retry" } : { action: "accept", reason: kind ? `${kind}: accepted without a same-conversation retry` : "accepted without a same-conversation retry" }) as DecisionPoints[P][1];
    }
    if (point === "attempt") {
      const a = obs as AttemptObservation;
      const f = o.freshAttempt;
      if (!f || a.attempts >= f.maxAttempts) return { action: "stop" } as DecisionPoints[P][1];
      const doubt = a.nonAnswer ? "non-answer" : a.failedChecks > 0 ? "failed checks" : a.confidence === null || a.confidence < f.minConfidence ? "low confidence" : "";
      return (doubt ? { action: "fresh_attempt", reason: doubt } : { action: "stop" }) as DecisionPoints[P][1];
    }
    return undefined;
  }
}

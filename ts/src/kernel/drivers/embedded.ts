import type { Effort, Message, ModelAdapter, ModelRef } from "../../core/types.ts";
import { runPhaseLoop, withFeedback } from "../../harnesses/common.ts";
import type { HarnessSession, SessionOutcome } from "../session.ts";

/**
 * The embedded driver (design doc 15 §3.4): HarnessKit's own model loop
 * (runtime/loop.ts) makes the decisions. For each agent phase it runs the loop
 * with the phase's tools, guards and submit tool, then hands the submission to
 * the session, which runs the gates and moves on. A failed gate continues the
 * same conversation with the gate's feedback, exactly as `runPhase` +
 * `withFeedback` did before the kernel existed.
 *
 * Durability is positional replay: the loop runs on the session's
 * DurableContext, so on resume the driver simply runs again from the top and
 * every model call and tool call is read back from the journal.
 */

export type ModelRole = { model: ModelRef; adapter: ModelAdapter; effort?: Effort };

export type EmbeddedOptions = {
  /** Models by phase role. `main` is required; phases whose role is missing use it. */
  roles: { main: ModelRole } & Record<string, ModelRole>;
  /** Default 16 000, as runPhase. A phase's budgets override it. */
  maxOutputTokens?: number;
};

/** Drive a session opened with `driver: "embedded"` to the end of the run. Crash and UnknownOutcome propagate. */
export async function runEmbedded(session: HarnessSession, opts: EmbeddedOptions): Promise<SessionOutcome> {
  if (session.driver !== "embedded") throw new Error(`runEmbedded: session ${session.runId} was opened for the ${session.driver} driver`);
  const ctx = session.context;
  while (session.active) {
    const view = session.currentPhase();
    if (!view) break;
    const role = opts.roles[view.role] ?? opts.roles.main;
    const tools = session.tools();
    const submit = session.submitTool();
    let input: string | Message[] = view.brief;
    for (;;) {
      const loop = await runPhaseLoop(ctx, {
        phase: view.label,
        model: role.model,
        adapter: role.adapter,
        system: view.instructions,
        input,
        tools,
        submit,
        maxSteps: view.budgets.maxSteps,
        maxOutputTokens: view.budgets.maxOutputTokens ?? opts.maxOutputTokens ?? 16_000,
        ...(role.effort ? { effort: role.effort } : {}),
        hooks: { beforeTool: (call) => session.guard(call) },
        redact: session.redactor,
      });
      const r = await session.settle({ outcome: loop.outcome, steps: loop.steps, messages: loop.messages, ...(loop.outcome === "submitted" && loop.submitted ? { payload: loop.submitted.input } : {}) });
      if (r.status !== "feedback") break;
      input = withFeedback(loop, r.feedback);
    }
  }
  return session.outcome();
}

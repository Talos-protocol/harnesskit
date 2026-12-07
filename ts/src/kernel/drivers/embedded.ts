import { userMessage, type Effort, type Message, type ModelAdapter, type ModelRef } from "../../core/types.ts";
import { runLoop } from "../../runtime/loop.ts";
import type { HarnessSession, SessionOutcome } from "../session.ts";

/**
 * The embedded driver (design doc 15 §3.4): HarnessKit's own model loop
 * (runtime/loop.ts) makes the decisions. For each agent phase it runs the loop
 * with the phase's tools, guards and submit tool, then hands the submission to
 * the session, which runs the gates and moves on. A failed gate continues the
 * same conversation with the gate's feedback.
 *
 * This is the only place the model loop is driven: every recipe runs through
 * it (the pre-kernel `runPhase` / `withFeedback` helpers are gone).
 *
 * Durability is positional replay: the loop runs on the session's
 * DurableContext, so on resume the driver simply runs again from the top and
 * every model call and tool call is read back from the journal.
 */

export type ModelRole = { model: ModelRef; adapter: ModelAdapter; effort?: Effort };

export type EmbeddedOptions = {
  /** Models by phase role. `main` is required; phases whose role is missing use it. */
  roles: { main: ModelRole } & Record<string, ModelRole>;
  /** Default 16 000. A phase's budgets override it. */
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
    // The phase tag lets recordings and scripted fixtures tell phases (and per-item entries) apart.
    let messages: Message[] = [userMessage(view.brief)];
    for (;;) {
      const loop = await runLoop(ctx, {
        model: role.model,
        adapter: role.adapter,
        system: `[phase:${view.label}]\n${view.instructions}`,
        messages,
        tools: [...tools, submit],
        budgets: { max_steps: view.budgets.maxSteps },
        max_output_tokens: view.budgets.maxOutputTokens ?? opts.maxOutputTokens ?? 16_000,
        phase: view.label,
        ...(role.effort ? { effort: role.effort } : {}),
        hooks: { beforeTool: (call) => session.guard(call) },
        redact: session.redactor,
      });
      const r = await session.settle({ outcome: loop.outcome, steps: loop.steps, messages: loop.messages, ...(loop.outcome === "submitted" && loop.submitted ? { payload: loop.submitted.input } : {}) });
      if (r.status !== "feedback") break;
      // Continue the same conversation with the gate's feedback.
      messages = [...loop.messages, { role: "user", parts: [{ type: "text", text: r.feedback }] }];
    }
  }
  return session.outcome();
}

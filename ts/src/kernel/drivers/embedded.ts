import { ContextEngine, COMPACTION_GUIDANCE } from "../../context/index.ts";
import { textOf, userMessage, type Effort, type Message, type ModelAdapter, type ModelRef, type StepRequest, type Usage } from "../../core/types.ts";
import { runLoop, type LoopAssist, type CompiledStep } from "../../runtime/loop.ts";
import { DEFAULT_MAX_RESULT_CHARS, type Tool } from "../../runtime/tool.ts";
import { artifactReadTool, SEARCH_TOOL, ToolRouter, withOffload } from "../../tools/index.ts";
import { ALWAYS_LOADED, caseSummaryText, embeddedSkillText, modelFamily, modelNotes, integrationProcessors, memoryItems, PLAYBOOK_TOP_K, SUBMIT_NUDGES, submitNudge, transcriptText } from "../integration.ts";
import type { HarnessSession, Integration, PhaseView, SessionOutcome } from "../session.ts";
import { decide, type StepObservation } from "../decisions.ts";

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
 *
 * Integrated path (the harness sets any of `skills`, `memory`, `context`,
 * `tools`; doc 16 §4). Per phase entry:
 * - tools: a ToolRouter over the phase's tools (offloaded to the blob store
 *   above `context.offloadChars`), `memory_search` / `memory_note` and
 *   `artifact_read`; above `tools.deferAbove` the phase's tools are found with
 *   `tool_search`. The loop reads the offered tools every step and the router
 *   re-applies the history's searches (`restore`), because replay returns a
 *   search's journaled result without running it.
 * - context: memory (playbook bullets for the phase, the project note index)
 *   is read once per entry as journaled activities; every model call is then
 *   compiled by a fresh ContextEngine (pinned = phase instructions, then the
 *   skill index; the phase's skills; the case; memory fenced as data). The
 *   summarizer is a journaled activity, and compacted history is adopted.
 * Every input is either journaled or a pure function of the journal, so a
 * crashed run resumes without a NondeterminismError.
 */

export type ModelRole = { model: ModelRef; adapter: ModelAdapter; effort?: Effort };

export type EmbeddedOptions = {
  /**
   * Models by phase role. `main` is required; phases whose role is missing use it.
   * `summarizer`, if given, writes compaction summaries (default: the phase's model).
   */
  roles: { main: ModelRole } & Record<string, ModelRole>;
  /** Default 16 000. A phase's budgets override it. */
  maxOutputTokens?: number;
};

/** Drive a session opened with `driver: "embedded"` to the end of the run. Crash and UnknownOutcome propagate. */
export async function runEmbedded(session: HarnessSession, opts: EmbeddedOptions): Promise<SessionOutcome> {
  if (session.driver !== "embedded") throw new Error(`runEmbedded: session ${session.runId} was opened for the ${session.driver} driver`);
  const ctx = session.context;
  const integ = session.integration;
  while (session.active) {
    const view = session.currentPhase();
    if (!view) break;
    const role = opts.roles[view.role] ?? opts.roles.main;
    if (integ) {
      await runIntegratedEntry(session, view, role, opts, integ);
      continue;
    }
    const tools = session.tools();
    const submit = session.submitTool();
    // The phase tag lets recordings and scripted fixtures tell phases (and per-item entries) apart.
    let messages: Message[] = [userMessage(view.brief)];
    let nudges = 0;
    for (;;) {
      const nudging = nudges > 0;
      const loop = await runLoop(ctx, {
        model: role.model,
        adapter: role.adapter,
        system: `[phase:${view.label}]\n${view.instructions}${notesFor(session, role.model)}`,
        messages,
        tools: nudging ? [submit] : [...tools, submit],
        budgets: { max_steps: nudging ? 1 : view.budgets.maxSteps },
        max_output_tokens: view.budgets.maxOutputTokens ?? opts.maxOutputTokens ?? 16_000,
        phase: view.label,
        ...(role.effort ? { effort: role.effort } : {}),
        hooks: { beforeTool: (call) => session.guard(call) },
        redact: session.redactor,
        assist: nudging ? undefined : assistFor(session, submit.spec.name),
      });
      if ((loop.outcome === "end_turn" || loop.outcome === "budget_exhausted") && nudges < SUBMIT_NUDGES) {
        nudges++;
        messages = withUserText(loop.messages, submitNudge(submit.spec.name, loop.outcome));
        continue;
      }
      const r = await session.settle({ outcome: loop.outcome, steps: loop.steps, messages: loop.messages, ...(loop.outcome === "submitted" && loop.submitted ? { payload: loop.submitted.input } : {}) });
      if (r.status !== "feedback") break;
      // Continue the same conversation with the gate's feedback.
      nudges = 0;
      messages = [...loop.messages, { role: "user", parts: [{ type: "text", text: r.feedback }] }];
    }
  }
  return session.outcome();
}

/** One phase entry on the integrated path: routed tools, offload, compiled context. */
async function runIntegratedEntry(session: HarnessSession, view: PhaseView, role: ModelRole, opts: EmbeddedOptions, integ: Integration): Promise<void> {
  const ctx = session.context;
  const { blobs } = integ;
  const submit = session.submitTool();

  // Tools: the phase's own (offloaded above the threshold), then memory and artifact_read, behind the router.
  const offloaded = session.tools(view.id).map((t) =>
    withOffload(t, blobs, { maxChars: Math.min(integ.context.offloadChars, t.spec.max_result_chars ?? DEFAULT_MAX_RESULT_CHARS), redact: session.redactor }),
  );
  const memoryTools = session.memory.tools({ untrusted: integ.untrustedInput }).map((t) => withOffload(t, blobs, { maxChars: integ.context.offloadChars, redact: session.redactor }));
  const router = new ToolRouter([...offloaded, ...memoryTools, artifactReadTool(blobs)], { ...(integ.deferAbove ? { deferAbove: integ.deferAbove } : {}), alwaysLoad: ALWAYS_LOADED });
  const phaseTools = router.forPhase(["*"]);
  const searched = new Set<string>();
  const offered = (history: readonly Message[]): Tool[] => {
    // Replay returns a search's journaled result without running it, so re-apply every search in the history.
    const fresh = history.filter((m) => m.parts.some((p) => p.type === "tool_call" && p.name === SEARCH_TOOL && !searched.has(p.id)));
    for (const m of fresh) for (const p of m.parts) if (p.type === "tool_call" && p.name === SEARCH_TOOL) searched.add(p.id);
    if (fresh.length > 0) phaseTools.restore(fresh);
    return [...phaseTools.current(), submit];
  };

  // Context inputs fixed for the entry. Memory reads are journaled activities (skipped when memory is off).
  const memory =
    session.memory.mode === "off" ? [] : memoryItems(await session.memory.procedural.top(view.id, PLAYBOOK_TOP_K), await session.memory.project.index());
  const pinned = `[phase:${view.label}]\n${view.instructions}${notesFor(session, role.model)}`;
  const phaseSkill = embeddedSkillText(session.skillsFor(view.id), submit.spec.name);
  const summarizer = opts.roles["summarizer"] ?? role;
  const summarize = async (msgs: Message[]): Promise<string> => {
    const req: StepRequest = {
      model: summarizer.model,
      system: "You condense an agent's earlier work into notes it will rely on later.",
      messages: [userMessage(`<transcript>\n${transcriptText(msgs)}\n</transcript>\n\n${COMPACTION_GUIDANCE}`)],
      tools: [],
      max_output_tokens: 4000,
    };
    // A model call: journaled, so replay reads the summary back instead of asking again.
    const out = await ctx.activity<{ text: string; usage: Usage }>(
      "context.summarize",
      req,
      async () => {
        const r = await summarizer.adapter.step(req);
        return { text: textOf(r.message), usage: r.usage };
      },
      { effect: "pure" },
    );
    return out.text;
  };
  const compile = async (history: Message[]): Promise<CompiledStep> => {
    // A fresh engine per call: its summary cache must not make a live run and its replay differ.
    const engine = new ContextEngine({
      budgetTokens: integ.context.budgetTokens,
      clearAfterTurns: integ.context.clearAfterTurns,
      clearBatch: integ.context.clearBatch,
      offloadChars: integ.context.offloadChars,
      redact: session.redactor,
      processors: integrationProcessors(view.id),
    });
    const c = await engine.compile({
      pinned,
      skillIndex: integ.skillIndex,
      phaseSkill,
      caseSummary: caseSummaryText(caseViewOf(session)(session.status().case as Record<string, unknown>)),
      memory,
      history,
      blobs,
      summarize,
    });
    return { system: c.system, messages: c.messages, compacted: c.compacted !== undefined, prefixLength: c.prefixLength };
  };

  // The entry's full transcript (never compacted): what gates read as `s.toolCalls`.
  const transcript: Message[] = [userMessage(view.brief)];
  let messages: Message[] = [...transcript];
  let nudges = 0;
  for (;;) {
    const nudging = nudges > 0;
    const loop = await runLoop(ctx, {
      model: role.model,
      adapter: role.adapter,
      system: pinned,
      messages,
      tools: nudging ? () => [submit] : offered,
      context: compile,
      budgets: { max_steps: nudging ? 1 : view.budgets.maxSteps },
      max_output_tokens: view.budgets.maxOutputTokens ?? opts.maxOutputTokens ?? 16_000,
      phase: view.label,
      ...(role.effort ? { effort: role.effort } : {}),
      hooks: { beforeTool: (call) => session.guard(call) },
      redact: session.redactor,
      assist: nudging ? undefined : assistFor(session, submit.spec.name),
    });
    transcript.push(...loop.appended);
    if ((loop.outcome === "end_turn" || loop.outcome === "budget_exhausted") && nudges < SUBMIT_NUDGES) {
      nudges++;
      const text = submitNudge(submit.spec.name, loop.outcome);
      transcript.push(userMessage(text));
      messages = withUserText(loop.messages, text);
      continue;
    }
    const r = await session.settle({ outcome: loop.outcome, steps: loop.steps, messages: transcript, ...(loop.outcome === "submitted" && loop.submitted ? { payload: loop.submitted.input } : {}) });
    if (r.status !== "feedback") return;
    nudges = 0;
    const feedback: Message = { role: "user", parts: [{ type: "text", text: r.feedback }] };
    transcript.push(feedback);
    messages = [...loop.messages, feedback];
  }
}

/** The model family's notes as a suffix for the phase instructions, when the harness turns them on. */
function notesFor(session: HarnessSession, model: string): string {
  const on = session.harness.spec.modelNotes;
  if (!(typeof on === "function" ? on(session.input) : on)) return "";
  const notes = modelNotes(modelFamily(model));
  return notes ? `\n\n## Notes for this model\n${notes}` : "";
}

/** The harness's loop assists for this run, with the budget warning pointed at the phase's submit tool. */
function assistFor(session: HarnessSession, submitName: string): LoopAssist | undefined {
  const spec = session.harness.spec.loop;
  const a = typeof spec === "function" ? spec(session.input) : spec;
  const decider = session.decider;
  const step = decider ? { step: (o: StepObservation) => decide(session.context, decider, "step", o) } : {};
  if (!a) return decider ? step : undefined;
  return { ...a, ...(a.budgetWarning ? { budgetWarning: { ...a.budgetWarning, submit: a.budgetWarning.submit ?? submitName } } : {}), ...step };
}

/** Append a user text turn, merged into a trailing user message (tool results) so roles keep alternating. */
function withUserText(messages: readonly Message[], text: string): Message[] {
  const last = messages.at(-1);
  if (last && last.role === "user") return [...messages.slice(0, -1), { ...last, parts: [...last.parts, { type: "text", text }] }];
  return [...messages, userMessage(text)];
}

/** The recipe's view of the case for the model's context (`context.caseView`), or the case itself. */
function caseViewOf(session: HarnessSession): (data: Record<string, unknown>) => Record<string, unknown> {
  return session.harness.spec.context?.caseView ?? ((d) => d);
}

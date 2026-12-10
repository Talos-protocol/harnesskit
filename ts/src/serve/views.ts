import type { HarnessSession, JsonSchema } from "../kernel/index.ts";

/**
 * What a host sees of a run. `compactStatus` is `hk_status`: small enough
 * (about 1K tokens) to call after every context compaction. `fullView` is
 * what `hk_open` and an accepted `hk_submit` return: the phase's
 * instructions, brief, tool schemas and submission schema.
 */

export type CompleteBy = {
  /** The MCP tool that ends the phase. */
  tool: "hk_submit";
  /** The harness's own name for the submission (for the skill's wording). */
  submission: string;
  description: string;
  /** Required payload fields. */
  required: string[];
  /** Gates the server runs on the payload before the phase is accepted. */
  gates: string[];
};

export type CompactStatus = {
  run_id: string;
  harness: string;
  state: string;
  reason?: string;
  phase: string | null;
  label: string | null;
  attempt: number | null;
  brief?: string;
  /** Installed skills (host folder names) that drive this phase: load them before working. */
  skills?: string[];
  tools?: string[];
  complete_by?: CompleteBy;
  last_feedback?: string;
  /** Recent gate verdicts, oldest first: "<phase>/<gate>: pass|fail". */
  gates: string[];
  /** The case file, each field cut to a short JSON preview. */
  case: Record<string, string>;
  /**
   * Set when this phase belongs to a smaller model and the host has a subagent for it
   * (`.claude/agents/harnesskit-<role>.md`, installed by `harnesskit init`): the host hands
   * the phase to that subagent instead of working it on its main model.
   */
  delegate?: { role: string; subagent: string };
  next: string;
};

/** Phase role (a driver role such as "worker" or "reviewer") → the host subagent that works it. */
export type Delegates = Record<string, string>;

export type FullView = Omit<CompactStatus, "brief" | "tools" | "case"> & {
  instructions?: string;
  brief?: string;
  tools?: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
  submit_schema?: Record<string, unknown>;
  case?: Record<string, string>;
};

/** About 1K tokens of JSON. */
export const STATUS_BUDGET_CHARS = 3600;

export function compactStatus(s: HarnessSession, delegates: Delegates = {}): CompactStatus {
  for (const [brief, feedback, field, gates] of [
    [1200, 600, 160, 8],
    [700, 400, 100, 6],
    [400, 250, 60, 4],
    [200, 150, 30, 2],
  ] as const) {
    const out = build(s, { brief, feedback, field, gates }, delegates);
    if (JSON.stringify(out, null, 2).length <= STATUS_BUDGET_CHARS) return out;
  }
  const out = build(s, { brief: 120, feedback: 100, field: 0, gates: 1 }, delegates);
  out.case = {};
  return out;
}

export function fullView(s: HarnessSession, delegates: Delegates = {}): FullView {
  const { tools: _names, ...base } = build(s, { brief: Infinity, feedback: Infinity, field: 160, gates: 8 }, delegates);
  const view = s.currentPhase();
  if (!view) return base;
  return {
    ...base,
    instructions: view.instructions,
    brief: view.brief,
    tools: view.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })),
    submit_schema: view.submit.input_schema,
  };
}

type Limits = { brief: number; feedback: number; field: number; gates: number };

/**
 * What the host does with a delegated phase. The subagent reads this same status, so the text also
 * tells it to work the phase itself rather than hand it on.
 */
export function delegateNext(runId: string, label: string, subagent: string, retry: boolean): string {
  return (
    `${retry ? "The last attempt failed its gates (last_feedback). " : ""}This phase runs on a smaller model: hand it to the ${subagent} subagent (Claude Code: the Agent tool with subagent_type "${subagent}"; Antigravity: invoke_subagent with ${subagent}) with the prompt ` +
    `"Work the ${label} phase of HarnessKit run ${runId}${retry ? ", fixing what its last_feedback reports," : ""} and submit it with hk_submit; reply with what you submitted and the gate results." ` +
    `Do not work this phase on your own model. When the subagent returns, call hk_status and continue. ` +
    `(If you are ${subagent}: work the phase yourself. Call hk_status with detail "full", use this phase's tools through hk_call_tool, then call hk_submit; stop once the phase is accepted.)`
  );
}

function build(s: HarnessSession, lim: Limits, delegates: Delegates = {}): CompactStatus {
  const st = s.status();
  const view = s.currentPhase();
  const out: CompactStatus = {
    run_id: st.runId,
    harness: st.harness,
    state: st.state,
    ...(st.reason !== undefined ? { reason: cut(st.reason, lim.feedback) } : {}),
    phase: st.phase,
    label: st.label,
    attempt: st.attempt,
    gates: st.gates.slice(-lim.gates).map((g) => `${g.phase}/${g.gate}: ${g.pass ? "pass" : "fail"}`),
    case: {},
    next: "",
  };
  if (view) {
    const phase = s.harness.spec.phases[view.id];
    const schema = view.submit.input_schema as JsonSchema;
    out.brief = cut(view.brief, lim.brief);
    const skills = (st.skills ?? []).map((n) => (n.startsWith("harnesskit-") ? n : `harnesskit-${n}`));
    if (skills.length) out.skills = skills;
    out.tools = view.tools.map((t) => t.name);
    out.complete_by = {
      tool: "hk_submit",
      submission: view.submit.name,
      description: view.submit.description,
      required: Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [],
      gates: phase && phase.kind !== "code" ? (phase.gates ?? []).map((g) => g.id) : [],
    };
    if (view.feedback !== undefined) out.last_feedback = cut(view.feedback, lim.feedback);
    const subagent = view.role !== "main" ? delegates[view.role] : undefined;
    if (subagent) out.delegate = { role: view.role, subagent };
    out.next = subagent
      ? delegateNext(st.runId, view.label, subagent, view.feedback !== undefined)
      : view.feedback !== undefined
        ? `Attempt ${view.attempt}: fix what last_feedback reports, then call hk_submit again with a new request_id.`
        : `${skills.length ? `Follow the ${skills.join(", ")} skill${skills.length > 1 ? "s" : ""}. ` : ""}Work on the ${view.label} phase (hk_call_tool for this phase's tools, your own tools for edits), then call hk_submit. hk_status with detail "full" shows the instructions and schemas.`;
  } else {
    out.next = st.state === "succeeded" ? "The run succeeded: every gate passed. Call hk_finish to close it." : `The run is ${st.state}. Call hk_open to start a new run.`;
  }
  if (lim.field > 0) {
    for (const [k, v] of Object.entries(st.case as Record<string, unknown>)) {
      if (v !== undefined) out.case[k] = cut(typeof v === "string" ? v : JSON.stringify(v), lim.field);
    }
  }
  return out;
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 20))}… [+${text.length - max + 20} chars]`;
}

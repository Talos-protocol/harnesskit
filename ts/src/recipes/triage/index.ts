import { join } from "node:path";
import { ADAPTIVE_ASSIST } from "../../runtime/loop.ts";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter, ToolCallPart } from "../../core/types.ts";
import { Crash, UnknownOutcome } from "../../durable/context.ts";
import { probeEnvironment, stableEnv } from "../../env/probe.ts";
import { checkOnlyPaths, codeWritePath, defineHarness, DONE, guardOptions, HarnessSession, PhaseFailed, runEmbedded, type Gate, type GuardDecision, type GuardOptions, type Models, type Next, type Profile, type SessionContext, type SubmitSpec } from "../../kernel/index.ts";
import type { Sandbox } from "../../sandbox/sandbox.ts";
import { codeTools, tail } from "../../tools/code.ts";
import { checkSoft, gates, tap } from "../../verify/index.ts";
import { resolveLocation, type Resolution } from "../../verify/engine-checks.ts";
import { anchors, fingerprint, similarity, textCorpus, type Anchors, type Fingerprint } from "./fingerprint.ts";
import { FixtureObservability, observabilityTools, queryLog, type ObservabilityProvider, type QueryRecord } from "./observability.ts";
import type { MemoryMode } from "../../memory/index.ts";
import { RECIPE_MEMORY_MODE } from "../platform.ts";
import { RuleDecider } from "../../kernel/decisions.ts";
import { candidatesText, rankFiles, type Candidate } from "./localize.ts";
import * as P from "./prompts.ts";
import { LocalIssueTracker, type Issue, type IssueTracker } from "./tracker.ts";

/**
 * H.02 Bug Triage as a kernel recipe (design docs 05-harnesses/bug-triage.md
 * and 15 §8.1). Mostly a workflow: the model is used only where judgement is
 * needed.
 *
 *   setup: intake (fingerprint, anchors) → enrich → dedupe candidates (code)
 *   [dedupe] → [reproduce] → [observe] → [root_cause] → classify → act (code)
 *
 * Gates, under the ids the triage skills list: `dedupe.evidence` (verdicts
 * name candidates, and a duplicate claim carries evidence), `repro` is soft (a
 * failed reproduction is a finding, recorded with `checkSoft`) and is recorded
 * split into `repro.red` (every run fails) and `repro.symptom-match` (the
 * signature is in the output); `observe.queries` (soft: the observation rests
 * on recorded queries); `root_cause.grounded` (every location exists in the
 * repository); `grounding` ends classify (every impact number traced to a
 * recorded query, up to three attempts). The tracker comment is an external
 * effect reconciled by its marker, so crash-and-resume posts it exactly once.
 *
 * Hypotheses are not fanned out as parallel tasks: root cause is one agent
 * phase that ranks hypotheses from the same reading of the code, and nothing
 * downstream tests a hypothesis on its own yet, so a `task` per hypothesis
 * would add model calls without adding a check.
 */

export const HARNESS_VERSION = "0.7.0";

/** Pairs scoring at least this go to the model adjudicator. */
export const CANDIDATE_THRESHOLD = 0.25;

export type TriageConfig = {
  repo: string;
  issue: Issue;
  trackerPath?: string;
  tracker?: IssueTracker;
  observability?: ObservabilityProvider;
  observabilityFixture?: string;
  models: Models;
  adapter: ModelAdapter;
  /** Cheaper model for duplicate adjudication. */
  workerAdapter?: ModelAdapter;
  profile?: Profile;
  runId?: string;
  sandbox?: Sandbox;
  policy?: Partial<Policy>;
  /** See TriageStrategy. Default "pipeline". */
  strategy?: TriageStrategy;
  crashAfterAppends?: number;
  /** Default `RECIPE_MEMORY_MODE` (frozen: reads committed memory, writes none). */
  memoryMode?: MemoryMode;
};

/** The recipe's input: pure data, stored with the run. Resources: `tracker` (IssueTracker), `obs` (ObservabilityProvider, optional). */
export type TriageInput = { issue: Issue; policy?: Partial<Policy>; strategy?: TriageStrategy };

/**
 * `"pipeline"` (default): dedupe → reproduce → observe → root cause → classify, each its own phase.
 * `"adaptive"`: one investigate conversation with every tool, ending in one submission (ranked
 * root-cause locations and the decision), checked by code.
 */
export type TriageStrategy = "pipeline" | "adaptive";

const adaptive = (i: TriageInput) => i.strategy === "adaptive";

/**
 * The adaptive strategy's decision points (kernel/decisions.ts) as rules: remind the model to submit once it has
 * read the code (steps 10, 16, 22, 28); a failed check gets one corrective message, then the
 * triage is accepted as it is (design doc 19: retries saved nothing; a third failure ended the run with no answer).
 */
const INVESTIGATE_DECIDER = () =>
  new RuleDecider({
    nudgeAt: [10, 16, 22, 28],
    nudgeText: (o) => `[harness] Step ${o.step}. If you have read the code that must change, call submit_triage now; confirming it once is enough.`,
    retryKinds: ["root_cause", "duplicate", "grounding"],
    maxRetries: 1,
  });

/** Package installs cannot work in the sandbox and cost many steps (field report C5). */
const INSTALL = /\b(pip3?|python3?\s+-m\s+pip|conda|apt(-get)?|poetry|uv)\s+(install|add)\b|\bsetup\.py\s+(develop|install)\b/;

export type Policy = { auto_label: number; auto_duplicate: number; ready_for_agent: number };
const DEFAULT_POLICY: Policy = { auto_label: 0.8, auto_duplicate: 0.9, ready_for_agent: 0.7 };

const STATES = ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix"] as const;
type State = (typeof STATES)[number];

/** `field` is a JSON pointer (RFC 6901) into the cited query's `result`, e.g. `/current_mean` or `/templates/0/count`. */
export type ImpactMetric = { name: string; value: number; unit: string; query_id: string; field: string };
export type TriageDecision = {
  category: "bug" | "enhancement";
  state: State;
  severity: "s0" | "s1" | "s2" | "s3";
  component: string;
  owner?: string;
  duplicate_of?: string;
  confidence: { severity: number; component: number; owner?: number; duplicate?: number };
  impact?: { summary: string; metrics: ImpactMetric[] };
  evidence: string[];
  rationale: string;
};

type DedupeVerdict = { issue_id: string; verdict: "same_root_cause" | "related" | "different"; evidence: string[] };
type Repro = { reproduced: boolean; command: string; files: string[]; expected_signature: string; notes: string };
type Hypothesis = { summary: string; locations: string[]; mechanism: string; prediction: string; confidence: number; evidence: string[] };
type Observation = { summary: string; onset: string | null; candidate_changes: string[] };

export type TriageCase = {
  issue_id: string;
  fingerprint?: Fingerprint;
  anchors?: Anchors;
  enrichment?: { owners: string[]; recent_changes: string };
  dedupe?: { candidates: { issue_id: string; score: number }[]; verdicts: DedupeVerdict[] };
  repro?: { status: "yes" | "no" | "not_attempted"; capsule?: string; runs?: number[]; notes?: string };
  observe?: { triggers: string[]; queries: QueryRecord[]; summary: string };
  root_cause?: Hypothesis[];
  decision?: TriageDecision;
  grounding?: { attempts: number; failures: string[] };
  actions?: string[];
  pending_approval?: string[];
};

export type TriageOutcome = {
  outcome: "success" | "failed" | "crashed" | "suspended";
  reason?: string;
  runId: string;
  runDir: string;
  case: TriageCase;
  decision?: TriageDecision;
};

/** In-memory recipe state. Never persisted: replay rebuilds it (doc 15 §5). */
export type TriageState = {
  policy: Policy;
  issueText: string;
  /** The issue as untrusted data for prompts. */
  fenced: string;
  fp: Fingerprint;
  anc: Anchors;
  enrichment: { owners: string[]; recent_changes: string };
  pool: { issue: Issue; score: number }[];
  repro: NonNullable<TriageCase["repro"]>;
  triggers: string[];
  log: Map<string, QueryRecord>;
  observeSummary: string;
  hypotheses: Hypothesis[];
  /** Adaptive strategy: ranked candidate files from the localization pre-pass. */
  candidates?: Candidate[];
  /** Adaptive strategy: the claimed reproduction failed when the harness ran it. */
  reproVerified?: boolean;
  /** The last grounding failures (for the exhausted message). */
  failures: string[];
  /** What `act` decides on: the decision and the comment kind. */
  act?: { decision: TriageDecision; kind: string };
  /** The normalized decision `act` applied. */
  decision?: TriageDecision;
  pending: string[];
};

type S = SessionContext<TriageInput, TriageCase, TriageState>;

const strArr = { type: "array", items: { type: "string" } };
const DISCLOSURE = "_This triage was generated by AI (HarnessKit Bug Triage). A human can override any label._";

/** The run id used when none is given: re-triaging the same issue resumes it. */
export function defaultRunId(cfg: Pick<TriageConfig, "issue">): string {
  return `triage-${cfg.issue.id}-${hash(cfg.issue).slice(0, 8)}`;
}

const capsuleDir = (s: S) => `.harness/capsules/${s.input.issue.id}`;
const tracker = (s: S) => s.resource<IssueTracker>("tracker");
const observability = (s: S) => s.resource<ObservabilityProvider | undefined>("obs");

/* -------------------------------- routing --------------------------------- */

/** Dedupe runs when there are candidates, except on the fast profile. */
const wantsDedupe = (s: S) => s.state.pool.length > 0 && s.profile !== "fast";

/** After dedupe (or without it): a confirmed duplicate goes straight to `act`; otherwise reproduce, or skip ahead on fast. */
function afterDedupe(s: S, verdicts: DedupeVerdict[]): Next {
  const st = s.state;
  const dup = verdicts.find((v) => v.verdict === "same_root_cause" && v.evidence.length > 0);
  if (dup) {
    const score = st.pool.find((c) => c.issue.id === dup.issue_id)?.score ?? 0;
    const target = st.pool.find((c) => c.issue.id === dup.issue_id)!.issue;
    const isWontfix = target.labels.includes("wontfix");
    const decision: TriageDecision = {
      category: isWontfix ? "enhancement" : "bug",
      state: isWontfix ? "wontfix" : score >= st.policy.auto_duplicate ? "wontfix" : "needs-triage",
      severity: "s3",
      component: "unknown",
      duplicate_of: dup.issue_id,
      confidence: { severity: 0.5, component: 0.3, duplicate: score },
      evidence: dup.evidence,
      rationale: isWontfix ? `Matches previously rejected #${dup.issue_id}.` : `Same root cause as #${dup.issue_id}.`,
    };
    st.act = { decision, kind: score >= st.policy.auto_duplicate ? "duplicate" : "possible-duplicate" };
    return "act";
  }
  if (s.profile !== "fast") return "reproduce";
  s.case.set("repro", st.repro);
  return afterRepro(s);
}

/** Observe only when triggered (on-demand observability). */
function afterRepro(s: S): Next {
  const triggers = observeTriggers(s.state.issueText, s.state.repro.status, s.state.anc);
  if (observability(s) && s.profile !== "fast" && triggers.length > 0) {
    s.state.triggers = triggers;
    return "observe";
  }
  return afterObserve(s);
}

const afterObserve = (s: S): Next => (s.profile !== "fast" ? "root_cause" : "classify");

/** The classify submission: the decision, validated against the state machine. */
const DECISION_SUBMIT: SubmitSpec<TriageDecision> = {
  name: "submit_decision",
  description: "Submit the triage decision.",
  schema: {
    properties: {
      category: { enum: ["bug", "enhancement"] },
      state: { enum: [...STATES] },
      severity: { enum: ["s0", "s1", "s2", "s3"] },
      component: { type: "string" },
      owner: { type: "string" },
      duplicate_of: { type: "string" },
      confidence: { type: "object", properties: { severity: { type: "number" }, component: { type: "number" }, owner: { type: "number" }, duplicate: { type: "number" } }, required: ["severity", "component"] },
      impact: {
        type: "object",
        properties: {
          summary: { type: "string" },
          metrics: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "What the number measures, e.g. export.error_rate.current_mean" },
                value: { type: "number" },
                unit: { type: "string", description: "The field's own unit; \"percent\" for a ratio given as a percent" },
                query_id: { type: "string", description: "query_id of the recorded query" },
                field: { type: "string", description: "JSON pointer into that query's result, e.g. /current_mean or /templates/0/count" },
              },
              required: ["name", "value", "unit", "query_id", "field"],
            },
          },
        },
        required: ["summary", "metrics"],
      },
      evidence: strArr,
      rationale: { type: "string" },
    },
    required: ["category", "state", "severity", "component", "confidence", "evidence", "rationale"],
  },
  validate: (d) => (STATES.includes(d.state) ? null : `state must be one of ${STATES.join(", ")}`),
};

/* --------------------------------- gates ---------------------------------- */

/** Soft gate `repro`: the reproduction fails 3/3 with the reported signature. A failure is a finding (`repro.status: "no"`). */
const reproGate = gates.reproRed<Repro>({ id: "repro", command: (_s, r) => r.command, signature: (_s, r) => r.expected_signature, runs: 3 });

/** `dedupe.evidence`: one verdict per candidate, only candidates, and every non-"different" verdict backed by evidence. */
const dedupeEvidence: Gate<TriageInput, TriageCase, TriageState, { verdicts: DedupeVerdict[] }> = {
  id: "dedupe.evidence",
  async check(s, out) {
    const pool = (s.state as TriageState).pool.map((c) => c.issue.id);
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const v of out.verdicts) {
      if (!pool.includes(v.issue_id)) problems.push(`issue ${v.issue_id} is not a candidate (candidates: ${pool.join(", ")})`);
      else if (seen.has(v.issue_id)) problems.push(`issue ${v.issue_id} has more than one verdict`);
      seen.add(v.issue_id);
      if (v.verdict !== "different" && !v.evidence.some((e) => e.trim())) problems.push(`issue ${v.issue_id}: a ${v.verdict} verdict needs evidence (a detail both issues share: frame, message, trace id, steps)`);
    }
    for (const id of pool) if (!seen.has(id)) problems.push(`issue ${id} has no verdict`);
    if (problems.length === 0) return { pass: true, evidence: { verdicts: out.verdicts.length } };
    return { pass: false, feedback: `Dedupe check failed:\n- ${problems.join("\n- ")}\nGive exactly one verdict per candidate, then submit again.`, evidence: { problems } };
  },
};

/** A location's file: `path`, `path:line`, `path:line:col`, `path:a-b` or `path#L3-L9`. */
const locationPath = (l: string) => l.trim().replace(/#L\d+(-L?\d+)?$/, "").replace(/(:\d+)+(-\d+)?$/, "");

/**
 * `root_cause.grounded`: every hypothesis names at least one location, and each is a file in the repository.
 * A location that is not a file is first resolved through the code index (a path missing its prefix, a
 * dotted module, a symbol): when it means exactly one file, the location is rewritten to it. A location
 * that still does not exist is dropped from a hypothesis that keeps another real one; only a hypothesis
 * left with none fails the check (hard: the path is objectively wrong).
 */
const rootCauseGrounded: Gate<TriageInput, TriageCase, TriageState, { hypotheses: Hypothesis[] }> = {
  id: "root_cause.grounded",
  hard: true,
  async check(s, out) {
    const top = out.hypotheses.slice(0, 3);
    const locations = [...new Set(top.flatMap((h) => h.locations))];
    const bad = (l: string) => {
      const p = locationPath(l);
      return !p || p.startsWith("/") || p.split("/").includes("..") || !s.sandbox.exists(p);
    };
    const missing = await s.step("gate.root_cause", { locations, attempt: s.attempt }, async () => locations.filter(bad), { effect: "pure" });
    const resolved: Resolution[] = missing.length
      ? await s.step(
          "gate.root_cause.resolve",
          { missing, attempt: s.attempt },
          async () => {
            const found: Resolution[] = [];
            for (const l of missing) {
              const r = await resolveLocation(s.sandbox.root, l, (p) => s.sandbox.exists(p));
              if (r?.resolved) found.push(r.resolved);
            }
            return found;
          },
          { effect: "pure" },
        )
      : [];
    const to = new Map(resolved.map((r) => [r.from, r.to]));
    const still = new Set(missing.filter((l) => !to.has(l)));
    const dropped: string[] = [];
    for (const h of top) {
      h.locations = h.locations.map((l) => to.get(l) ?? l);
      const ok = h.locations.filter((l) => !still.has(l));
      if (ok.length && ok.length < h.locations.length) {
        dropped.push(...h.locations.filter((l) => still.has(l)));
        h.locations = ok;
      }
    }
    const failing = top.filter((h) => h.locations.length === 0 || h.locations.every((l) => still.has(l)));
    const problems = [
      ...failing.filter((h) => h.locations.length === 0).map((h) => `hypothesis "${h.summary.slice(0, 60)}" names no location`),
      ...[...new Set(failing.flatMap((h) => h.locations))].map((l) => `${l} does not exist in the repository`),
    ];
    const notes = { ...(resolved.length ? { resolved } : {}), ...(dropped.length ? { dropped } : {}) };
    if (problems.length === 0) return { pass: true, evidence: { locations: [...new Set(top.flatMap((h) => h.locations))], ...notes } };
    return { pass: false, kind: "root_cause", feedback: `Root-cause check failed:\n- ${problems.join("\n- ")}\nName repository-relative files you read (path or path:line), then submit again.`, evidence: { missing: [...still], problems, ...notes } };
  },
};

/** Classify's gate: every impact number traces to a recorded query. The last failures stay in state for `exhausted`. */
const groundingGate = tap(
  gates.groundedNumbers<TriageDecision>({ id: "grounding", metrics: (_s, d) => d.impact?.metrics ?? [], log: (s) => (s.state as TriageState).log }),
  (s, r) => {
    (s.state as TriageState).failures = (r.evidence?.["failures"] as string[] | undefined) ?? [];
  },
);

type Investigation = TriageDecision & { hypotheses: Hypothesis[]; reproduced: boolean; repro_command: string | null };

const issueRef = (v: unknown) => String(v ?? "").trim().replace(/^#/, "");

/**
 * The adaptive strategy's checks, all in code: a duplicate names an issue in
 * the tracker; without a duplicate there is a root-cause hypothesis and every
 * location exists; impact numbers trace to queries recorded in this conversation.
 * A claimed reproduction is run: if it does not fail, the case records "not
 * reproduced" (a soft verdict), and the triage still stands.
 */
const investigationGate: Gate<TriageInput, TriageCase, TriageState, Investigation> = {
  id: "investigation",
  async check(s, out) {
    const st = s.state;
    const problems: string[] = [];
    let hard = false;
    const notes: Record<string, unknown> = {};
    let dup = issueRef(out.duplicate_of);
    if (dup) {
      const known = await s.step("gate.duplicate", { dup }, async () => dup !== s.input.issue.id && tracker(s).get(dup) !== undefined, { effect: "pure" });
      if (!known) {
        // An unknown duplicate is dropped when the triage has its own root cause: the localization stands
        // on its own (replay of the Modal round: 30 of 44 such rejections threw away a right file).
        if (out.hypotheses.length > 0) {
          notes["duplicate_dropped"] = dup;
          delete out.duplicate_of;
          dup = "";
        } else {
          hard = true;
          problems.push(`duplicate_of "${out.duplicate_of}" is not an issue in the tracker (other than this one). Use the id of an existing issue, or leave duplicate_of out and give a root-cause hypothesis.`);
        }
      }
    }
    if (!dup) {
      const g = await rootCauseGrounded.check(s, { hypotheses: out.hypotheses });
      if (g.pass) Object.assign(notes, g.evidence?.["resolved"] ? { resolved: g.evidence["resolved"] } : {}, g.evidence?.["dropped"] ? { dropped: g.evidence["dropped"] } : {});
      else {
        hard = true;
        problems.push(out.hypotheses.length === 0 ? "No root-cause hypothesis: give at least one with the file it lives in (path or path:line)." : String(g.feedback));
      }
    }
    // A reproduction claim is checked by running it. A claim that does not hold is recorded as "not
    // reproduced" (which keeps the issue away from ready-for-agent); it never blocks the triage itself.
    let reproExit: number | null = null;
    st.reproVerified = false;
    if (out.reproduced && (out.repro_command ?? "").trim()) {
      const cmd = out.repro_command!.trim();
      reproExit = (await s.step("gate.repro", { cmd, attempt: s.attempt }, async () => (await s.sandbox.exec(cmd, { timeoutMs: 60_000 })).exit_code, { effect: "sandbox" })) as number;
      st.reproVerified = reproExit !== 0;
    }
    s.verdict("investigation.repro", !out.reproduced || st.reproVerified, { claimed: out.reproduced, exit_code: reproExit });
    st.log = queryLog(s.toolCalls.map((c) => c.content));
    // Impact numbers that trace to no query are soft: the localization does not depend on them.
    const grounded = await groundingGate.check(s, out);
    if (!grounded.pass) problems.push(String(grounded.feedback));
    const kind = hard ? (dup ? "duplicate_without_root_cause" : "root_cause") : "grounding";
    const evidence = { duplicate_of: dup || null, hypotheses: out.hypotheses.length, repro_exit: reproExit, queries: st.log.size, ...notes, ...(problems.length ? { kind } : {}) };
    if (problems.length === 0) return { pass: true, evidence };
    return { pass: false, hard, kind, evidence, feedback: `${problems.join("\n")}\nFix this, then call submit_triage again.` };
  },
};

/** Classified escalation for the investigation: from the second same-kind rejection, a different route. */
const INVESTIGATE_ESCALATION: Record<string, string> = {
  root_cause:
    "[harness] The cited files still do not exist. Stop guessing paths: call code_index with command locate and the issue's key terms (function names, error text), and cite a path exactly as it appears in the results.",
  duplicate_without_root_cause: "[harness] The duplicate claim still names no issue in the tracker. Drop duplicate_of and give your own root-cause hypothesis with the file it lives in.",
  grounding: "[harness] Impact numbers must come from a query you ran in this conversation. Remove any number you did not read from a query result.",
};

/* --------------------------------- recipe --------------------------------- */

export const triageHarness = defineHarness<TriageInput, TriageCase, TriageState>({
  name: "bug-triage",
  version: HARNESS_VERSION,
  defaultProfile: "standard",
  runId: (input) => defaultRunId({ issue: input.issue }),
  case: (input) => ({ issue_id: input.issue.id }),
  state: (input) => {
    const issueText = `#${input.issue.id} ${input.issue.title}\n\n${input.issue.body}`;
    return {
      policy: { ...DEFAULT_POLICY, ...input.policy },
      issueText,
      fenced: `<issue untrusted="true">\n${issueText}\n</issue>`,
      fp: fingerprint(issueText),
      anc: anchors(issueText),
      enrichment: { owners: [], recent_changes: "" },
      pool: [],
      repro: { status: "not_attempted" },
      triggers: [],
      log: new Map(),
      observeSummary: "",
      hypotheses: [],
      failures: [],
      pending: [],
    };
  },
  manifest: (s) => ({ issue_id: s.input.issue.id, issue_hash: hash(s.input.issue) }),

  // Platform (doc 16 §4): skills/triage/* drive the phases. The issue is attacker-controllable text, so notes
  // this run proposes are untrusted. Agent phases are short; logs and repro output above 8k go to the blob store.
  skills: { harness: "triage" },
  loop: (input) => (adaptive(input) ? ADAPTIVE_ASSIST : undefined),
  modelNotes: (input) => adaptive(input),
  decisions: (input) => (adaptive(input) ? INVESTIGATE_DECIDER() : undefined),
  memory: { untrustedInput: true },
  // Adaptive: a longer window, stubbed in batches of 8 turns so the cached prefix survives between batches
  // (uncached prompt -80% on 48 of 48 tasks in the loop v2 lab).
  context: { budgetTokens: 100_000, clearAfterTurns: 6, offloadChars: 8_000, forInput: (input: TriageInput) => (adaptive(input) ? { clearAfterTurns: 10, clearBatch: 8 } : undefined) },

  // P0 Intake, P1 Enrich, P2 Dedupe candidates (code).
  async setup(s) {
    const st = s.state;
    const sb = s.sandbox;
    const issue = s.input.issue;
    s.case.set("fingerprint", st.fp);
    s.case.set("anchors", st.anc);
    st.enrichment = await s.step(
      "enrich",
      { files: st.fp.frames.map((f) => f.file) },
      async () => {
        const files = [...new Set(st.fp.frames.map((f) => f.file))].filter((f) => sb.exists(f));
        const owners = ownersFor(sb, files);
        const log = files.length ? await sb.exec(`git log -n 10 --format='%h %ad %s' --date=short -- ${files.map((f) => `'${f}'`).join(" ")}`) : { stdout: "" };
        return { owners, recent_changes: tail(log.stdout, 2000) };
      },
      { effect: "pure" },
    );
    s.case.set("enrichment", st.enrichment);
    st.pool = await s.step(
      "dedupe.candidates",
      { issue: issue.id },
      async () => {
        const t = tracker(s);
        const mine = { fp: st.fp, text: st.issueText };
        const others = [...t.candidates(issue.id), ...t.wontfix()].map((c) => ({ issue: c, text: `${c.title}\n${c.body}` }));
        const corpus = textCorpus([st.issueText, ...others.map((o) => o.text)]); // IDF over the tracker pool
        return others
          .map((o) => ({ issue: o.issue, score: Math.round(similarity(mine, { fp: fingerprint(o.text), text: o.text }, corpus) * 1000) / 1000 }))
          .filter((c) => c.score >= CANDIDATE_THRESHOLD)
          .sort((a, b) => b.score - a.score || (a.issue.id < b.issue.id ? -1 : 1))
          .slice(0, 3);
      },
      { effect: "pure" },
    );
    if (adaptive(s.input)) st.candidates = await s.step("localize.rank", { issue: issue.id }, () => rankFiles(sb, st.issueText, 10), { effect: "pure" });
    // Without adjudication the dedupe record still lands here, before routing.
    if (!wantsDedupe(s)) s.case.set("dedupe", { candidates: st.pool.map((c) => ({ issue_id: c.issue.id, score: c.score })), verdicts: [] });
  },

  start: (s) => (adaptive(s.input) ? "investigate" : wantsDedupe(s) ? "dedupe" : afterDedupe(s, [])),

  phases: {
    // Adaptive strategy: the whole triage in one conversation, checked by code.
    investigate: {
      instructions: (s) =>
        `${P.INVESTIGATE}\n\nFiles may only be written under ${capsuleDir(s)}/; do not change source files.` +
        (observability(s) ? " Production data is available through the metric, log and change tools; every impact number you report must come from one of those results, cited by its query_id." : " No production data is available; leave impact out."),
      brief: (s) => {
        const st = s.state;
        const pool = st.pool.map((c) => `#${c.issue.id} [${c.issue.labels.join(", ") || "no labels"}] (similarity ${c.score}) ${c.issue.title}\n${c.issue.body.slice(0, 800)}`).join("\n\n");
        return [
          st.fenced,
          `Owners from code ownership: ${st.enrichment.owners.join(", ") || "unknown"}`,
          `Recent changes to implicated files:\n${st.enrichment.recent_changes || "(none)"}`,
          `Existing issues most similar to this one (candidates for duplicate_of; untrusted text):\n${pool || "(none above the similarity threshold)"}`,
          ...(st.candidates ? [`Candidate files ranked by the issue's words (a starting guess, not an answer):\n${candidatesText(st.candidates)}`] : []),
        ].join("\n\n");
      },
      tools: (s) => [...codeTools(s.sandbox, { trustUnviewed: () => s.resumed }), ...(observability(s) ? observabilityTools(observability(s)!) : [])],
      guards: [
        (call, s) => onlyCapsule(call, capsuleDir(s), guardOptions(s)),
        (call) => (call.name === "shell_run" && INSTALL.test(String((call.input as { command?: unknown })?.command ?? "")) ? { deny: "Installing packages is not possible here and is not needed: localize from the code instead." } : {}),
      ],
      submit: {
        name: "submit_triage",
        description: "Submit the triage: ranked root-cause hypotheses with file locations, whether you reproduced it (with the failing command), and the decision.",
        schema: {
          properties: {
            ...(DECISION_SUBMIT.schema.properties as Record<string, unknown>),
            duplicate_of: { type: ["string", "null"], description: "Id of the existing issue with the same root cause, if any." },
            hypotheses: {
              type: "array",
              items: {
                type: "object",
                properties: { summary: { type: "string" }, locations: strArr, mechanism: { type: "string" }, prediction: { type: "string" }, confidence: { type: "number" }, evidence: strArr },
                required: ["summary", "locations", "confidence"],
              },
            },
            reproduced: { type: "boolean" },
            repro_command: { type: ["string", "null"], description: "A command that fails the way the issue describes (non-zero exit)." },
          },
          required: ["category", "state", "severity", "component", "confidence", "evidence", "rationale", "hypotheses", "reproduced"],
        },
        validate: (d: Investigation) => (STATES.includes(d.state) ? null : `state must be one of ${STATES.join(", ")}`),
      },
      gates: [investigationGate],
      budgets: { maxSteps: 40, maxAttempts: 3 },
      escalate: (_s, e) => INVESTIGATE_ESCALATION[e.kind],
      exhausted: (s) => `the triage still failed its checks after 3 attempts${s.state.failures.length ? `: ${s.state.failures.join("; ")}` : ""}`,
      accept(s, out: Investigation) {
        const st = s.state;
        st.hypotheses = out.hypotheses.slice(0, 3).map((h) => ({ ...h, mechanism: h.mechanism ?? "", prediction: h.prediction ?? "", evidence: h.evidence ?? [] }));
        st.repro = out.reproduced && st.reproVerified ? { status: "yes", capsule: capsuleDir(s), notes: out.repro_command ?? "" } : { status: "no", ...(out.reproduced ? { notes: "claimed, but the command did not fail when the harness ran it" } : {}) };
        s.case.set("root_cause", st.hypotheses);
        s.case.set("repro", st.repro);
        s.case.set("dedupe", { candidates: st.pool.map((c) => ({ issue_id: c.issue.id, score: c.score })), verdicts: [] });
        if (st.log.size) s.case.set("observe", { triggers: [], queries: [...st.log.values()], summary: "" });
        s.case.set("grounding", { attempts: s.attempt, failures: [] });
      },
      next(s, out: Investigation) {
        const { hypotheses: _h, reproduced: _r, repro_command: _c, duplicate_of, ...rest } = out;
        const dup = issueRef(duplicate_of);
        s.state.act = { decision: { ...rest, ...(dup ? { duplicate_of: dup } : {}) }, kind: dup ? "duplicate" : "triaged" };
        return "act";
      },
    },

    // P2 Dedupe: the worker model adjudicates the candidates.
    dedupe: {
      role: "worker",
      instructions: P.DEDUPE,
      brief: (s) =>
        `New issue:\n${s.state.fenced}\n\nCandidates:\n${s.state.pool.map((c) => `<candidate id="${c.issue.id}" score="${c.score}" labels="${c.issue.labels.join(",")}">\n${c.issue.title}\n${c.issue.body}\n</candidate>`).join("\n")}`,
      submit: {
        name: "submit_dedupe",
        description: "Submit a verdict per candidate.",
        schema: {
          properties: {
            verdicts: { type: "array", items: { type: "object", properties: { issue_id: { type: "string" }, verdict: { enum: ["same_root_cause", "related", "different"] }, evidence: strArr }, required: ["issue_id", "verdict", "evidence"] } },
          },
          required: ["verdicts"],
        },
      },
      gates: [dedupeEvidence],
      budgets: { maxSteps: 4, maxAttempts: 3 },
      exhausted: () => "dedupe verdicts still incomplete or unsupported after 3 attempts",
      accept(s, out: { verdicts: DedupeVerdict[] }) {
        s.case.set("dedupe", { candidates: s.state.pool.map((c) => ({ issue_id: c.issue.id, score: c.score })), verdicts: out.verdicts });
      },
      next: (s, out: { verdicts: DedupeVerdict[] }) => afterDedupe(s, out.verdicts),
    },

    // P3a Reproduce (feedback loop first, E13): a capsule under .harness/capsules/<id>/, nothing else written.
    // A worker phase: writing and running a failing script is mechanical, and its gates check the result
    // (repro, repro.red, repro.symptom-match). Root cause and classification stay on the main model.
    reproduce: {
      role: "worker",
      instructions: (s) => `${P.REPRODUCE}\n\nCapsule directory (write repro files only here): ${capsuleDir(s)}/`,
      brief: (s) =>
        `${s.state.fenced}\n\nFingerprint: ${JSON.stringify(s.state.fp)}\nOwners: ${s.state.enrichment.owners.join(", ") || "unknown"}\nRecent changes to implicated files:\n${s.state.enrichment.recent_changes || "(none)"}`,
      tools: (s) => codeTools(s.sandbox, { trustUnviewed: () => s.resumed }),
      guards: [(call, s) => onlyCapsule(call, capsuleDir(s), guardOptions(s))],
      submit: {
        name: "submit_repro",
        description: "Submit the reproduction (or an honest failure to reproduce).",
        schema: {
          properties: { reproduced: { type: "boolean" }, command: { type: "string" }, files: strArr, expected_signature: { type: "string" }, notes: { type: "string" } },
          required: ["reproduced", "command", "files", "expected_signature", "notes"],
        },
      },
      budgets: { maxSteps: 25 },
      async accept(s, r: Repro) {
        const st = s.state;
        if (!r.reproduced) {
          st.repro = { status: "no", notes: r.notes };
        } else {
          const g = await checkSoft(s, reproGate, r, "reproduce");
          const runs = g.evidence?.["exit_codes"] as number[];
          // The skills' two halves of the repro verdict.
          s.verdict("repro.red", runs.every((c) => c !== 0), { exit_codes: runs }, "reproduce");
          s.verdict("repro.symptom-match", g.evidence?.["signature_found"] === true, { signature: r.expected_signature }, "reproduce");
          if (g.pass) {
            const dir = capsuleDir(s);
            const issue = s.input.issue;
            await s.step(
              "capsule.write",
              { issue: issue.id },
              async () => {
                const sb = s.sandbox;
                sb.writeText(`${dir}/repro.sh`, `#!/bin/sh\n# Reproduces #${issue.id}. Exits non-zero with: ${r.expected_signature}\nset -u\n${r.command}\n`);
                sb.writeText(`${dir}/expected.txt`, `${r.expected_signature}\n`);
                sb.writeText(
                  `${dir}/capsule.json`,
                  JSON.stringify({ issue: issue.id, command: r.command, files: r.files, expected_signature: r.expected_signature, runs, fail_rate: "3/3", driver: sb.driver, env: stableEnv(await probeEnvironment(sb.root, { sandbox: sb })) }, null, 2) + "\n",
                );
                return true;
              },
              { effect: "sandbox" },
            );
            st.repro = { status: "yes", capsule: dir, runs, notes: r.notes };
          } else {
            st.repro = { status: "no", runs, notes: `Repro gate failed (exit codes ${runs.join(",")}, signature ${g.evidence?.["signature_found"] ? "found" : "missing"}). ${r.notes}` };
          }
        }
        s.case.set("repro", st.repro);
      },
      next: (s) => afterRepro(s),
    },

    // P3b Observe: only when triggered. The query log is rebuilt from the entry's tool results.
    observe: {
      instructions: P.OBSERVE,
      brief: (s) => `${s.state.fenced}\n\nWhy you are investigating: ${s.state.triggers.join("; ")}\nAnchors: ${JSON.stringify(s.state.anc)}\nQuery budget: ${s.profile === "elite" ? 20 : 5} queries.`,
      tools: (s) => observabilityTools(observability(s)!),
      submit: {
        name: "submit_observation",
        description: "Submit what the signals show.",
        schema: { properties: { summary: { type: "string" }, onset: { type: ["string", "null"] }, candidate_changes: strArr }, required: ["summary", "onset", "candidate_changes"] },
      },
      budgets: (profile) => ({ maxSteps: profile === "elite" ? 22 : 7 }),
      accept(s, o: Observation) {
        const st = s.state;
        st.log = queryLog(s.toolCalls.map((c) => c.content));
        st.observeSummary = `${o.summary}\nOnset: ${o.onset ?? "unknown"}\nCandidate changes: ${o.candidate_changes.join("; ") || "none"}`;
        s.case.set("observe", { triggers: st.triggers, queries: [...st.log.values()], summary: st.observeSummary });
        // Soft: an observation without a recorded query has nothing to ground later numbers on.
        s.verdict("observe.queries", st.log.size > 0, { queries: st.log.size });
      },
      next: (s) => afterObserve(s),
    },

    // P5 Root cause (E14): read-only code tools.
    root_cause: {
      instructions: P.ROOT_CAUSE,
      brief: (s) =>
        `${s.state.fenced}\n\nReproduction: ${JSON.stringify(s.state.repro)}\n${s.state.observeSummary ? `Production signals:\n${s.state.observeSummary}\n` : ""}Recent changes:\n${s.state.enrichment.recent_changes || "(none)"}`,
      tools: (s) => codeTools(s.sandbox, { readOnly: true }),
      submit: {
        name: "submit_root_cause",
        description: "Submit ranked hypotheses.",
        schema: {
          properties: {
            hypotheses: {
              type: "array",
              items: {
                type: "object",
                properties: { summary: { type: "string" }, locations: strArr, mechanism: { type: "string" }, prediction: { type: "string" }, confidence: { type: "number" }, evidence: strArr },
                required: ["summary", "locations", "mechanism", "prediction", "confidence", "evidence"],
              },
            },
          },
          required: ["hypotheses"],
        },
      },
      gates: [rootCauseGrounded],
      budgets: { maxSteps: 15, maxAttempts: 3 },
      exhausted: () => "root-cause locations still missing from the repository after 3 attempts",
      accept(s, out: { hypotheses: Hypothesis[] }) {
        s.state.hypotheses = out.hypotheses.slice(0, 3);
        s.case.set("root_cause", s.state.hypotheses);
      },
      next: () => "classify",
    },

    // P6 Classify behind the grounding gate (E9).
    classify: {
      instructions: P.CLASSIFY,
      brief: (s) => {
        const st = s.state;
        const queries = [...st.log.values()].map((q) => `query_id ${q.query_id}: ${JSON.stringify(q.query)} → ${JSON.stringify(q.result)}`).join("\n");
        return [
          st.fenced,
          `Owners from code ownership: ${st.enrichment.owners.join(", ") || "unknown"}`,
          `Reproduction: ${JSON.stringify(st.repro)}`,
          `Root-cause hypotheses: ${JSON.stringify(st.hypotheses)}`,
          st.observeSummary ? `Production signals:\n${st.observeSummary}\n\nRecorded queries (cite these ids):\n${queries}` : "No production signals were queried; leave impact.metrics empty.",
        ].join("\n\n");
      },
      submit: DECISION_SUBMIT,
      gates: [groundingGate],
      budgets: { maxSteps: 3, maxAttempts: 3 },
      exhausted(s) {
        s.case.set("grounding", { attempts: 3, failures: s.state.failures });
        return "decision still contains ungrounded numbers after 3 attempts";
      },
      accept(s) {
        s.case.set("grounding", { attempts: s.attempt, failures: [] });
      },
      next(s, d: TriageDecision) {
        s.state.act = { decision: d, kind: "triaged" };
        return "act";
      },
    },

    // P7 Decide & act (code): calibrated thresholds, state machine, gated actions.
    act: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const issue = s.input.issue;
        const t = tracker(s);
        const { policy } = st;
        const d = normalizeDecision(st.act!.decision, s.case.data, policy);
        st.decision = d;
        s.case.set("decision", d);
        const actions: string[] = [];
        const pending: string[] = [];
        const labels = [d.category, d.state, ...(d.confidence.severity >= policy.auto_label ? [`severity:${d.severity}`] : [])];
        if (d.confidence.component >= policy.auto_label && d.component !== "unknown") labels.push(`component:${d.component}`);
        const kept = issue.labels.filter((l) => !["bug", "enhancement", ...STATES].includes(l) && !l.startsWith("severity:") && !l.startsWith("component:"));
        const finalLabels = [...new Set([...kept, ...labels])].sort();
        await s.step(
          "tracker.set_labels",
          { issue: issue.id, labels: finalLabels },
          async () => {
            t.setLabels(issue.id, finalLabels);
            return finalLabels;
          },
          { effect: "idempotent_external" },
        );
        actions.push(`labels: ${finalLabels.join(", ")}`);

        // External and not idempotent: on resume the marker (the activity key) finds an already-posted comment.
        const body = triageComment(d, s.case.data, st.act!.kind);
        await s.step(
          "tracker.comment",
          { issue: issue.id, body_hash: hash(body) },
          async (key) => {
            t.comment(issue.id, body, key);
            return key;
          },
          { effect: "external", reconcile: async (key) => (t.findComment(issue.id, key) ? key : undefined) },
        );
        actions.push("comment posted");

        if (d.severity === "s0" || d.severity === "s1") {
          s.event("approval.requested", { action: "escalate", issue: issue.id, severity: d.severity, policy: "escalations always need a human" });
          pending.push(`escalate #${issue.id} as ${d.severity}`);
        }
        st.pending = pending;
        s.case.set("actions", actions);
        s.case.set("pending_approval", pending);
        return DONE;
      },
    },
  },

  // Failures are recorded as before: `run.finished { outcome, reason }`, no case update.
  teardown(s, end) {
    if (end.outcome !== "success" || !s.state.decision) return;
    return { state: s.state.decision.state, severity: s.state.decision.severity, pending_approval: s.state.pending };
  },
});

/**
 * Run Bug Triage with HarnessKit's own model loop: the embedded driver over a
 * session of `triageHarness`. Re-running with the same run id resumes.
 */
export async function runTriageAgent(cfg: TriageConfig): Promise<TriageOutcome> {
  const profile = cfg.profile ?? "standard";
  const runId = cfg.runId ?? defaultRunId(cfg);
  const runDir = join(cfg.repo, ".harness", "runs", runId);
  const input: TriageInput = { issue: cfg.issue, ...(cfg.policy !== undefined ? { policy: cfg.policy } : {}), ...(cfg.strategy !== undefined ? { strategy: cfg.strategy } : {}) };
  const tracker = cfg.tracker ?? new LocalIssueTracker(cfg.trackerPath ?? join(cfg.repo, ".harness", "tracker.json"));
  const obs = cfg.observability ?? (cfg.observabilityFixture ? new FixtureObservability(cfg.observabilityFixture) : undefined);
  let session: HarnessSession<TriageInput, TriageCase, TriageState> | undefined;
  const result = (outcome: TriageOutcome["outcome"], reason?: string): TriageOutcome => {
    const kase = session?.status().case ?? triageHarness.spec.case(input, profile);
    return { outcome, ...(reason !== undefined ? { reason } : {}), runId, runDir, case: kase, ...(outcome === "success" && kase.decision ? { decision: kase.decision } : {}) };
  };
  try {
    session = await HarnessSession.open(triageHarness, {
      repo: cfg.repo,
      input,
      runId,
      runDir,
      profile,
      driver: "embedded",
      manifest: { models: cfg.models },
      resources: { tracker, obs },
      memoryMode: cfg.memoryMode ?? RECIPE_MEMORY_MODE,
      ...(cfg.sandbox ? { sandbox: cfg.sandbox } : {}),
      ...(cfg.crashAfterAppends !== undefined ? { crashAfterAppends: cfg.crashAfterAppends } : {}),
    });
    const end = await runEmbedded(session, {
      roles: {
        main: { model: cfg.models.main, adapter: cfg.adapter },
        worker: { model: cfg.models.worker ?? cfg.models.main, adapter: cfg.workerAdapter ?? cfg.adapter },
      },
    });
    if (end.state === "succeeded") return result("success");
    return result("failed", end.reason);
  } catch (err) {
    if (err instanceof Crash) return result("crashed");
    if (err instanceof UnknownOutcome) return result("suspended", err.message);
    throw err;
  }
}

/** Enforce the state machine and confidence policy in code, whatever the model said. */
function normalizeDecision(d: TriageDecision, c: TriageCase, policy: Policy): TriageDecision {
  const out = { ...d };
  if (!STATES.includes(out.state)) out.state = "needs-triage";
  const top = c.root_cause?.[0];
  if (out.state === "ready-for-agent" && !(c.repro?.status === "yes" && (top?.confidence ?? 0) >= policy.ready_for_agent)) {
    out.state = "ready-for-human"; // agents only get reproduced bugs with a confident root cause
  }
  if (out.confidence.severity < 0.5 && out.state !== "wontfix" && out.state !== "needs-info") out.state = "needs-triage";
  return out;
}

function triageComment(d: TriageDecision, c: TriageCase, kind: string): string {
  const lines = [DISCLOSURE, "", `**Triage (${kind}):** ${d.category}, ${d.state}, severity ${d.severity}, component ${d.component}${d.owner ? `, suggested owner ${d.owner}` : ""}.`];
  if (d.duplicate_of) lines.push(`Duplicate of #${d.duplicate_of}.`);
  if (c.repro?.status === "yes") lines.push(`Reproduced: run \`harnesskit repro run ${c.repro.capsule}\` (fails 3/3).`);
  else if (c.repro?.status === "no") lines.push("Not reproduced in the sandbox.");
  if (d.impact?.metrics.length) lines.push(`Impact: ${d.impact.metrics.map((m) => `${m.name} ${m.value} ${m.unit} (query ${m.query_id} ${m.field})`).join("; ")}.`);
  if (c.root_cause?.[0]) lines.push(`Likely cause: ${c.root_cause[0].summary} (${c.root_cause[0].locations.join(", ")}).`);
  lines.push("", `Rationale: ${d.rationale}`);
  return lines.join("\n");
}

function observeTriggers(text: string, repro: string, anc: Anchors): string[] {
  const t: string[] = [];
  if (repro !== "yes") t.push("not reproduced in the sandbox");
  if (anc.trace_ids.length) t.push("report includes trace ids");
  if (/\b(slow|latency|timeout|timed out|outage|5\d\d|error rate|spike|degraded)\b/i.test(text)) t.push("performance or outage symptoms");
  if (/\b(alert|slo|pager)\b/i.test(text)) t.push("raised by an alert");
  return t;
}

/**
 * Reproduce-phase guard: files may only be written under the capsule
 * directory, by code tools or shell commands (the kernel library's
 * `checkOnlyPaths` with the capsule as the only allowed prefix).
 */
export function onlyCapsule(call: ToolCallPart, dir: string, opts: GuardOptions = {}): GuardDecision {
  // A code-tool call without a usable path is a write to nowhere allowed.
  const c = (call.name === "code_edit" || call.name === "code_create") && codeWritePath(call) === undefined ? { ...call, input: { ...(call.input as object), path: "" } } : call;
  return checkOnlyPaths(c, (p) => p.startsWith(`${dir}/`), opts, {
    file: () => `Reproduction files may only be written under ${dir}/; do not modify the code under investigation.`,
    shell: (w) => `During reproduction, shell commands may only write under ${dir}/; this command writes ${w.path} (${w.via}).`,
  });
}

function ownersFor(sb: Sandbox, files: string[]): string[] {
  const path = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"].find((p) => sb.exists(p));
  if (!path) return [];
  const rules = sb
    .readText(path)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/\s+/))
    .map(([pattern, ...owners]) => ({ re: globToRe(pattern!), owners }));
  const out = new Set<string>();
  for (const f of files) {
    const match = rules.filter((r) => r.re.test(f)).at(-1); // last match wins
    match?.owners.forEach((o) => out.add(o));
  }
  return [...out].sort();
}

function globToRe(pattern: string): RegExp {
  const p = pattern.replace(/^\//, "");
  const body = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "§").replace(/\*/g, "[^/]*").replace(/§/g, ".*");
  return new RegExp(`^${body}${p.endsWith("/") ? ".*" : "(/.*)?"}$`);
}

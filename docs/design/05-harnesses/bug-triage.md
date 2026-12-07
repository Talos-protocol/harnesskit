# H.02 — Bug Triage

Status: **Draft** · Registry: `harnesses/bug-triage` · Suite: `triage-labelled`

## 1. Mission and definition of done

Turn an incoming issue or alert into a **calibrated, evidence-backed triage decision**: duplicate or not, reproduced or not, production impact, when it started and what changed, introducing commit, likely root cause, severity, component, owner, and the next action. Act automatically only where measured precision allows; otherwise prepare the decision for a human.

A run succeeds when:

1. the `TriageDecision` validates against its schema;
2. every claim cites evidence from the case file;
3. **every number in the decision** (error rates, affected users, latency, onset time) matches a recorded observability query result (code-checked, §4);
4. the chosen action is permitted by the decision policy at the decision's confidence.

**Design stance:** this harness is mostly a **workflow** (ADR-006). The model is used for judgement: duplicate adjudication, reproduction, observability investigation, root-cause analysis, classification. Retrieval, enrichment, statistics, routing and actions are code.

## 2. Architecture

```
 issue / alert / crash report
  │
  ▼
 P0 [code] INTAKE ──────────── parse · normalize · flag untrusted content · extract stack traces, versions,
  │                            environment, trace/request IDs, timestamps · compute error fingerprint
  ▼
 P1 [code] ENRICH ──────────── symbolicate traces · map frames to files/owners · recent deploys & flag changes
  │                            · cheap signal snapshot if configured (error-group count, first/last seen)
  ▼
 P2 [code+model] DEDUPE ────── fingerprint + error-tracker group IDs + embeddings + lexical
  │                            adjudicate with cited evidence ── confirmed duplicate ──▶ P7
  ▼
 P3 ── evidence gathering (in parallel) ───────────────────────────────────────────────────────┐
  │   P3a (model) REPRODUCE ── sandbox at reported version · repro test/script (E5)              │
  │   P3b (model) OBSERVE ──── on-demand production investigation, only when triggered (§3.3)    │
  │                            metrics · logs · traces · errors · deploys · SLOs · flags         │
  └──────────────────────────────────────────────────────────────────────────────────────────┘
  ▼
 P4 [code] ATTRIBUTE ───────── bisect with the repro (if reproduced)
  │                            and/or onset → change correlation (if observed): change-point in the
  │                            error signal × deploys / flag flips / config changes in the window
  ▼
 P5 (model) ROOT CAUSE ─────── localize from trace + culprit diff + failing spans + log exemplars
  ▼
 P6 (model) CLASSIFY ───────── severity from measured impact · component · owner · structured output
  ▼
 P7 [code] DECIDE & ACT ────── grounding check → decision policy (calibrated thresholds) → auto-act | propose
                               optional: post-fix watch, hand-off to Coding Agent
```

## 3. Phases in detail

### 3.1 P0–P1 Intake and enrichment (code)
- The **error fingerprint** is a normalized stack signature: top-N in-app frames with line numbers stripped, plus the exception type and message template with volatile literals (numbers, ids, user strings) removed. Quoted identifiers that name what broke are kept (`reading 'total'` ≠ `reading 'name'`). The exact-signature hash exists only when there is at least one in-app frame: a generic frame-less error is not specific enough to hash.
- Intake also extracts **observability anchors**: trace IDs, request IDs, timestamps, service names, environment, release version. These make later queries precise instead of exploratory.
- Ownership comes from CODEOWNERS, refined by `git blame` on implicated lines and historical routing.
- If an error tracker is configured, P1 takes a **cheap snapshot**: event count, first/last seen and release of the error group. This is a single, bounded query, not an investigation.

### 3.2 P2 Dedupe (code + model)
- Candidates: fused score `w1·fingerprint_sim + w2·embedding_sim + w3·lexical`, plus an exact match on error-tracker group IDs when available (strongest signal).
  - Reference implementation (`fingerprint.ts#similarity`, no embeddings): an equal hash scores 1. Otherwise a weighted mean over the signals *both* issues have: top-weighted frame overlap (0.45), error type + template (0.25), and text (0.3). Text is TF-IDF cosine (BM25-style IDF over the tracker pool, stopwords removed, light stemming). A text-only report (common for behavioural bugs such as "bot talks over me") is scored on text alone instead of being diluted by signals it cannot have.
  - The same message shape with a different identifier counts as a contradiction. The same message from disjoint frames counts half. A shared trace id raises the score sharply, and a shared release version raises it a little.
  - Without frame overlap or a shared trace id the score is capped at 0.8, so text alone never reaches the auto-duplicate range. Pairs ≥ 0.25 go to the adjudicator, which stays the final judge.
- Model adjudication `same_root_cause | related | different` must cite evidence (frames, error template, group ID, same onset window, same culprit commit).
- Dedupe also searches **recorded won't-fix decisions** (an out-of-scope log), so rejected requests aren't re-litigated.
- Auto-link only above the calibrated threshold (§5).

### 3.3 P3b Observe: on-demand production investigation (model + code)

The agent uses observability **when the case needs it, not by default**. Each query costs money, adds latency and touches production data.

**Triggers.** The phase runs if any of these hold, and the reason is recorded in the case file:

| Trigger | Why observability helps |
|---|---|
| Reproduction failed or isn't attempted (production-only, data-dependent, intermittent) | Production signals become the primary evidence |
| Severity is uncertain (classification confidence below τ_sev) | Measured impact decides severity |
| The issue reports performance, timeouts, or partial outages | Only metrics and traces show it |
| An alert or SLO burn is the source of the issue | The signal *is* the bug report |
| A recent deploy or flag change touched the implicated area | Onset correlation can identify the change |
| The report contains trace or request IDs | Exact drill-down is cheap and decisive |

**Investigation plan.** The model drafts a short plan (questions → signals → queries) before querying, then works through it under a query budget:

1. **Scope:** which service, endpoint, environment and time window (anchored on intake timestamps, ±padding).
2. **Impact:** error rate / count, affected users or tenants, latency percentiles, SLO burn for the scope.
3. **Onset:** when it started; code runs **change-point detection** on the series and lists deploys, flag flips and config changes near the change point.
4. **Localization:** failing spans in exemplar traces → service → operation → code location; error attributes (status codes, exception types).
5. **Exemplars:** a few representative log lines and traces, linked by trace ID.

**Tools** (from `tools/observability`, 04 §5). All read-only, scoped and budgeted:

| Tool | Returns (summarized by code, never raw dumps) |
|---|---|
| `obs_metrics_query(signal, filters, window, step)` | Series summary: baseline vs. current, change points, percentiles, top dimensions by contribution |
| `obs_logs_search(query, filters, window, limit)` | Pattern clusters (templated messages with counts) + up to N redacted exemplars with trace IDs |
| `obs_traces_find(filters, window, status)` / `obs_trace_get(trace_id)` | Failing-span tree: service, operation, duration, status, error attributes, code location if instrumented |
| `obs_errors_group(group_id \| fingerprint)` | Count, first/last seen, releases affected, top tags |
| `obs_changes(window, services)` | Deploys, flag flips, config changes, migrations in the window |
| `obs_slo_status(service, window)` | SLO targets, burn rate, remaining error budget |

**Why code summarizes.** Raw metric series and log streams would flood the context and invite misreading. Code computes aggregates, baselines, change points, log-template clusters and top contributing dimensions; the model receives compact, typed summaries with handles to the full data (E3, `context/handles`).

**Every query is evidence.** Each call records `{ backend, query_text, window, filters, result_summary, result_ref, executed_at }` in the case file, so a human can re-run it and P7 can check numeric claims against it.

**Signals vs. stories.** Correlation between a change and an onset is reported as a *candidate*, with its timing gap and the competing changes in the same window, never as a proven cause unless bisect or a revert confirms it.

### 3.4 P3a Reproduce (model, sandboxed)
- Sandbox at the **reported version**, no network except the package mirror.
- Inputs now include observability exemplars: sanitized request shapes, error attributes and the failing span's parameters, which often make production-only bugs reproducible.
- **Feedback loop first (E13):** the goal is one command that is red-capable, deterministic, fast and agent-runnable. Once red, the repro is **minimised** until every element is load-bearing, which makes bisect faster and root cause clearer.
- Gate: fails at the reported version, deterministic ×3, single command. If `main` passes, record "possibly fixed on main" and search for the fixing commit.

### 3.5 P4 Attribute (code)
Two independent routes to the introducing change, used together when both are available:

| Route | Needs | Produces | Confidence |
|---|---|---|---|
| **Bisect** | Valid repro + known-good version | First-bad commit, verified (fails at commit, passes at parent) | High |
| **Onset correlation** | Observed change point + change log | Ranked candidate changes in the onset window, with timing gaps | Medium; high if a revert or rollback restored the signal |

When both agree, confidence is high. When they disagree, both are reported and the decision is flagged for a human.

### 3.6 P5 Root cause (model)
Inputs: stack trace, repro, culprit diff, failing spans, log exemplars, localization over implicated files (reuses `coding` P2 primitives).

Method (E14): check explanations in the order **state → environment → config → persistent data → code**, since many "bugs" are stale state or drift. Then 3–5 ranked, falsifiable hypotheses ("If X is the cause, then Y when Z"), tested one variable at a time with tagged probes in the sandbox, asking "why?" until the actual cause is reached. Output: up to 3 surviving hypotheses `{ summary, locations, mechanism, prediction, test_result, confidence, evidence }`. In elite, the top hypothesis gets a targeted failing test (Coding Agent P3) as confirmation.

### 3.7 P6 Classify (model)
- **Severity from measured impact when available:** the team-owned rubric maps signals to levels (data loss / security exposure / error rate × affected users / SLO burn / workaround available / regression vs. long-standing). Without observability data, severity is estimated from the report and confidence is lowered accordingly.
- Dynamic few-shot: the 5 most similar past issues with human final labels.
- Elite: 3× classification with different exemplar sets; disagreement lowers confidence.

### 3.8 P7 Decide and act (code)

**Grounding check (gate, E9).** Every numeric value and timestamp in the `TriageDecision` must match an observability query result or an intake field, within tolerance. Any ungrounded number fails the gate, which returns to P6 with the list of offending values. This removes the most damaging failure: a confident, made-up metric.

Each impact metric cites a `query_id` and a `field`, a JSON pointer into that query's result (`/current_mean`, `/templates/0/count`). The gate rejects the metric when the query is unknown, the pointer does not resolve to a number, or a name of the form `<metric>.<key>` names a different key than the pointer. It also rejects a value that does not match the number at the pointer. Matching allows float noise and rounding to the precision shown (within half a unit of the last decimal and at most 5% off, never to zero). The only unit conversion allowed is ratio ↔ percent (`0.098` ↔ `9.8` with unit `percent`). Any other unit must be the field's own. Matching a number at a stated pointer, instead of any number anywhere in the result, catches a real number reported under the wrong field, such as the baseline reported as the current value.

**Triage state machine.** Every issue ends with exactly one category label (`bug` | `enhancement`) and exactly one state label (`needs-triage` | `needs-info` | `ready-for-agent` | `ready-for-human` | `wontfix`). `ready-for-agent` is the hand-off to the Coding Agent. Every comment the harness posts starts with an AI-disclosure line.

Decision policy (code, team-owned):

| Action | Auto when | Otherwise |
|---|---|---|
| Link duplicate | dup confidence ≥ τ_dup | Comment "possible duplicate of #…" |
| Label component / severity | confidence ≥ τ_label | Suggested labels in a triage comment |
| Assign owner | owner confidence ≥ τ_owner | Suggest owner |
| Request info | Required fields missing and no observability anchors | — |
| Escalate (page, s0/s1) | **never auto** | Approval gate with impact numbers + query links |
| Suggest rollback of a candidate change | **never auto** | Proposed to a human with onset evidence |
| Hand off to Coding Agent | reproduced + root-cause confidence ≥ τ_fix + team opt-in | — |
| Post-fix watch (elite) | fix merged/deployed | Re-run the impact query after deploy; report whether the signal returned to baseline |

## 4. Case file and output contract

```text
TriageCase {
  issue: { id, title, body_ref (untrusted), reporter, created_at },
  fingerprint, anchors: { trace_ids[], request_ids[], timestamps[], services[], env, release },
  enrichment: { frames[], owners[], recent_changes[], error_group_snapshot? },
  dedupe: { candidates: [{ issue_id, score, verdict, evidence[] }] },
  repro: { status, script_ref?, version, runs: Verdict[] },
  observe?: {
    triggers[], plan[],
    queries: [{ id, backend, tool, query_text, window, filters, result_summary, result_ref, executed_at }],
    impact?: { error_rate, events, affected_users?, latency?, slo_burn?, query_ids[] },
    onset?: { change_point_at, candidate_changes: [{ change, gap_s, score }], query_ids[] }
  },
  attribution: { bisect?: { culprit, verified }, correlation?: { top_change, agreement_with_bisect? } },
  root_cause: [{ summary, locations[], confidence, evidence[] }],
  decision: TriageDecision, grounding: { checked_values[], failures[] }, actions_taken[]
}

TriageDecision {
  duplicate_of?, reproduced: "yes" | "no" | "not_attempted",
  impact?: { summary, metrics: [{ name, value, unit, window, query_id, field }] },   # field: JSON pointer into the query result
  onset?: { at, candidate_change?, evidence_route: "bisect" | "correlation" | "both" },
  culprit_commit?, severity: "s0" | "s1" | "s2" | "s3", component, owner?,
  confidence: { duplicate?, severity, component, owner?, attribution? },   # calibrated per field
  evidence: string[], next_action, rationale
}
```

## 5. Calibration and learning loop

- Field confidences are mapped through **calibration curves** fitted on historical labelled issues and refreshed as labels accumulate.
- Human corrections become few-shot exemplars, calibration points and eval examples (E12).
- **Query playbook:** observability queries that proved decisive (by service and failure type) are distilled into a per-service playbook, so later investigations start from proven queries instead of exploring. The playbook is a reviewed file in the repo.
- Drift monitor: if the weekly override rate on auto-actions exceeds budget, auto-actions for that field switch off until recalibrated.

## 6. Security, privacy and cost controls for observability

| Concern | Control |
|---|---|
| Write access to production systems | Observability credentials are **read-only** and scoped to configured services and environments |
| PII and secrets in logs and traces | Redaction runs in code **before** content reaches the model (patterns + field allow-list); raw data stays behind handles |
| Prompt injection via log lines (user-controlled strings) | Log content marked untrusted and fenced; observability tools can't trigger actions |
| Query cost and load on backends | Per-run query budget, max time range, max series/cardinality, rate limits per backend, cached results within a run |
| Data residency | Backends configured per environment; summaries, not raw data, are stored in the case file by default |
| Auditability | Every query is a trajectory event with its full text and window |

## 7. Profiles

| Knob | fast | standard | elite |
|---|---|---|---|
| Enrichment | fingerprint + owners | + recent changes, CI | + error-group snapshot |
| Dedupe | fingerprint + embeddings | + model adjudication | + group IDs + evidence check |
| Reproduce | — | yes (small budget) | yes (larger budget, multiple versions, observability exemplars) |
| Observe | — | on triggers; impact queries only, ≤ 5 queries | on triggers; impact + onset + trace drill-down, ≤ 20 queries |
| Attribute | — | onset correlation if observed | bisect + correlation, agreement check |
| Root cause | — | 1 hypothesis | 3 hypotheses + targeted test confirmation |
| Classification | single pass | single pass + few-shot | 3× self-consistency + few-shot |
| Post-fix watch | — | — | yes |

## 8. Backends

`tools/observability` is a provider interface (04 §5). Initial adapters:

- **OpenTelemetry-native:** Prometheus-compatible metrics (PromQL), Loki-style logs (LogQL), Tempo/Jaeger traces.
- **Vendors:** the common APM and error-tracking platforms, through their query APIs or the vendor's MCP server where one exists (`tools/mcp`).

Adapters normalize results into the summary types above, so the harness and its prompts are the same whichever backend a team uses. Which vendors ship first is decided by demand; the interface comes first.

## 9. Failure modes

| Failure | Mitigation |
|---|---|
| Invented or misread metrics | Code-computed summaries; grounding check on every number (P7 gate) |
| Correlation mistaken for causation | Onset correlation reported as a candidate with competing changes; bisect or revert needed for high confidence |
| Wrong time window or scope | Anchors from intake; plan reviewed against triggers; window recorded with every query |
| Expensive exploratory querying | Triggers, query budget, query playbook, cardinality limits |
| Prompt injection in issues or logs | Untrusted marking and fencing; read-only tools; escalations and rollbacks never automatic |
| Hallucinated reproduction | Reproduction counts only when the sandboxed run fails (E9) |
| Wrong duplicate merges | Evidence-cited adjudication + calibrated threshold |
| Severity inflation | Measured-impact rubric; calibration; escalation by approval only |
| Bisect over unbuildable history | Skip logic, bounded steps, cached builds; "inconclusive" is a valid result |

## 10. Eval plan

| Metric | Measures |
|---|---|
| Duplicate precision / recall @ auto threshold | P2 |
| Reproduction success rate; repro validity | P3a |
| **Severity accuracy with vs. without observability** | Value of P3b |
| **Onset attribution accuracy** (top candidate = labelled culprit change) | P3b + P4 correlation |
| **Grounding failure rate** (ungrounded numbers caught at P7) and **leak rate** (ungrounded numbers that reach output: must be 0) | P7 gate |
| Queries per issue, query cost, triage latency | Observability efficiency |
| Trigger precision (observability used when it changed the decision) | Whether "if needed" is tuned well |
| Bisect accuracy; severity macro-F1; component accuracy; owner top-1/top-3 | Core triage quality |
| Calibration error (ECE) per field; auto-action precision at τ | §5, P7 policy |

The `triage-labelled` suite gets **recorded observability fixtures** (metric series, log samples, traces, change logs) per incident, served by a fixture backend, so observability-dependent evals stay deterministic and free in CI. This works the same way as model cassettes.

**Ablations:** −observability (P3b off) · always-on vs. triggered observability · −change-point detection (model reads raw summaries) · −grounding gate · −fingerprint · −adjudication · −bisect · single vs. 3× classification.

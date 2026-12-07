---
name: triage-observe
description: >-
  Measure a bug's production impact and onset from observability data, with
  every number recorded and citable. Use in the triage observe phase, when a
  bug did not reproduce in the sandbox, when the report carries trace ids, or
  when it mentions latency, timeouts, 5xx, error rates, outages or an alert.
  Queries metrics, logs and changes through hk_call_tool within the query
  budget and submits a summary whose numbers all cite a query_id.
metadata:
  harnesskit:
    harness: triage
    phase: observe
    gates: [observe.queries, grounding]
    guards: [read-only]
    tools: [hk_status, hk_call_tool, hk_submit, obs_metrics_query, obs_logs_search, obs_changes]
    version: 0.1.0
---

# Observe: numbers with receipts

Every number you will ever report comes from a **recorded query**. Only calls made
through `hk_call_tool` are recorded, each with a `query_id`; classify's
`grounding` gate rejects any impact number that does not resolve to a field of
one of them. Numbers from your own web or shell tools are unrecordable.
Code summarises the series: you see baselines, change points, templates and
exemplars, never raw data.

## Steps

### 1. Confirm the phase

Call `hk_status(run_id)`. The brief lists why you are here (the triggers) and the
query budget: 5 queries on `standard`, 20 on `elite`.
Done when: `label` is `observe` and you have the triggers and the budget.

### 2. Plan the queries

One query per question, each tied to a trigger: **impact** (an error or latency
metric), **onset** (its change point, or a log template's `first_seen`),
**changes** near the onset. Metric names are in the `obs_metrics_query` tool
description. Keep one query spare for a follow-up.
Done when: your plan has at most budget minus one queries, each with the
question it answers.

### 3. Measure the impact

Call `hk_call_tool(run_id, "obs_metrics_query", {"metric": "...", "from": "...", "to": "..."}, request_id)`.
The result carries `query_id`, `query` and `result` with `baseline_mean`,
`current_mean`, `change_point_at`, `min`, `max`, `points`. Field shapes:
`references/fields.md`.
Done when: you hold a `query_id` whose `result` contains the impact number.

### 4. Find the onset

Take `change_point_at` from step 3, or call `obs_logs_search` with the error
template and read `first_seen`.
Done when: the onset is a timestamp read from a named field of a recorded query,
or `null` with the reason (no change point, flat series).

### 5. List the changes in the window

Call `obs_changes` from two hours before the onset to fifteen minutes after.
List every deploy, flag and config change in that window, nearest first. A
change near the onset is a **candidate**, not a cause.
Done when: `candidate_changes` holds every change in the window with its `ref`.

### 6. Submit the observation

Call `hk_submit(run_id, {"summary", "onset", "candidate_changes"}, request_id)`.
Write each number in `summary` with its receipt:
`error rate 0.042 (q:<query_id> /current_mean) vs 0.003 (/baseline_mean)`.
Done when: status is `accepted` and every number in `summary` names a
`query_id` and a field that exist in `case.observe.queries`.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `No data for metric X. Available: ...` | Wrong metric name | Pick from the listed names; this used a query, so drop a planned one |
| `change_point_at` is null | Flat series or window too narrow | Widen `from` to 24 h before the report, or use the log template's `first_seen` |
| Budget reached with a question open | Overlapping queries | Submit what you have; state the open question in `summary` so classify sets lower confidence |
| Two changes near the onset | Competing candidates | List both; name the evidence that would separate them (a flag scoped to one tenant, a deploy to one region) |
| Tool result is an error (`is_error`) | Provider unavailable | Submit `onset: null` with the error in `summary`; impact metrics will be empty in classify |

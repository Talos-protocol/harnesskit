---
name: triage-classify
description: >-
  Produce the triage decision (category, state, severity, component, owner,
  impact) with every impact number grounded in a recorded query. Use in the
  triage classify phase, when labelling or prioritising an issue, when
  choosing between ready-for-agent, ready-for-human, needs-info and wontfix, or
  when the grounding gate rejected a decision. Checks each number against its
  query field locally before submitting.
metadata:
  harnesskit:
    harness: triage
    phase: classify
    gates: [grounding]
    guards: [no-tools]
    tools: [hk_status, hk_submit, shell_run]
    version: 0.1.0
---

# Classify: one decision, every number grounded

The `grounding` gate checks each `impact.metrics` entry: its `query_id` is a
recorded query, its `field` is a JSON pointer to a number in that query's
`result`, and its `value` is that number, exact or rounded to the precision you
show (a ratio may be shown as a percent with unit `percent`). Three attempts,
then the run fails. Numbers you cannot ground do not go in `metrics`.

## Steps

### 1. Gather the inputs

Call `hk_status(run_id)`. Read `case.repro`, `case.root_cause`, `case.observe`
(with its `queries`), `case.enrichment.owners`.
Done when: you know the repro status, the top hypothesis and its confidence, and
the list of recorded `query_id`s (possibly empty).

### 2. Choose category and state

One category (`bug`, `enhancement`) and one state. Code enforces two rules
after you submit, so choose within them:
`ready-for-agent` needs `repro.status: yes` **and** top root-cause confidence of
0.7 or more (otherwise it becomes `ready-for-human`); severity confidence below
0.5 becomes `needs-triage` (except `wontfix`, `needs-info`). Definitions and
the `needs-info` question rule: `references/states.md`.
Done when: your state satisfies both rules, so code keeps it as submitted.

### 3. Set severity from measured impact

`s0` data loss, security exposure or outage; `s1` a major function broken for
many users; `s2` broken with a workaround, or for few users; `s3` minor. Prefer
a measured impact over the reporter's adjectives. `s0` and `s1` request a human
approval for escalation.
Done when: the severity's reason names a recorded metric or a sentence of the
issue.

### 4. Ground every number

For each impact number write
`{"name": "<metric>.<field>", "value", "unit", "query_id", "field": "/current_mean"}`.
Copy the value from the field; round only by dropping decimals. Save the
decision as JSON and check it against the case file:

```sh
node skills/triage/triage-classify/scripts/ground-check.mjs \
  .harness/runs/<run_id>/case.json decision.json
```

Done when: it prints `grounded: N metric(s)`; with no queries, `metrics` is `[]`.

### 5. Calibrate confidence and attribution

Give `confidence.severity`, `confidence.component` (and `owner`, `duplicate`
if set). Labels are applied automatically only at 0.8 or more. `owner` comes from
`case.enrichment.owners`, never from a guess. `evidence` lists the case fields
and query ids the decision rests on.
Done when: every confidence below 0.8 has a stated reason in `rationale`.

### 6. Submit the decision

Call `hk_submit(run_id, decision, request_id)`.
Done when: status is `accepted`, `gates` shows `grounding` passed, and
`case.decision.state` equals the state you submitted.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Feedback: `cites unknown query_id` | Number not from a recorded query | Remove the metric, or cite the `query_id` that holds it (listed in the feedback) |
| Feedback: `field /x does not exist` | Wrong pointer | Pick from the numeric fields the feedback lists (`/current_mean`, `/templates/0/count`) |
| Feedback: `the name says baseline_mean but the field is /current_mean` | Name and pointer disagree | Rename the metric after the field you cite, or cite the field the name says |
| Feedback: `is neither that value nor that value rounded` | Value computed or misread | Copy the number at the pointer; use unit `percent` with value x 100 for a ratio |
| `state` came back as `ready-for-human` | Code rule from step 2 | Accepted as designed; if the repro or confidence was wrong, say so in `rationale` for the human |
| Status `failed` after three attempts | Ungrounded numbers remained | Report the gate's last failures; the next run should submit `metrics: []` with the impact in prose |

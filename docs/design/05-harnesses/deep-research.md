# H.03 — Deep Research

Status: **Draft** · Registry: `harnesses/deep-research` · Suite: `research-qa`

## 1. Mission and definition of done

Answer an open-ended research question with a **complete, accurate, fully cited report** whose every factual claim is supported by a source the reader can check, within a declared budget.

A run succeeds when:

1. every factual claim in the report maps to at least one evidence span from a fetched source that supports it (verified, not asserted);
2. required sub-questions from the plan are answered or explicitly marked as unresolved;
3. contradictions between credible sources are surfaced, not silently resolved;
4. the budget is respected.

## 2. Architecture

Orchestrator-workers with iterative waves, following the structure Anthropic describes for its research system (lead agent, parallel sub-agents, a dedicated citation step), extended with an explicit claim graph and adversarial review.

```
 question
  │
  ▼
 P0 (model) SCOPE ───────────── interpret · assumptions · scope boundaries · output format · question type
  │                              → effort tier (E7): lookup | comparison | survey | deep investigation
  ▼
 P1 (model) PLAN ────────────── sub-questions (non-overlapping) · source strategy per sub-question
  │                              plan saved to the case file before any search (E8)
  ▼
 P2 ─── WAVE n ──────────────────────────────────────────────────────────────────────┐
  │  (model) LEAD dispatches researchers with delegation contracts (E11)               │
  │       ┌────────────┬────────────┬────────────┐                                  │
  │       ▼            ▼            ▼            ▼                                  │
  │   researcher   researcher   researcher   researcher     (worker models, parallel) │
  │   broad → narrow search · read · extract evidence spans · rate sources            │
  │       └──── findings: claims + evidence spans + source handles (≤ 2k tokens) ────┘
  │                        │
  │                        ▼
  │  [code] CLAIM GRAPH ── merge · dedupe sources · link support / contradict edges
  │                        │
  │                        ▼
  │  (model) GAP ANALYSIS ─ unanswered sub-questions · weakly supported claims ·
  │                        contradictions · new leads ── gaps & budget left? → WAVE n+1
  └──────────────────────────────────────────────────────────────────────────────────┘
  │ saturated or budget reached
  ▼
 P3 (model) OUTLINE ─────────── report structure from the claim graph (not from memory)
  ▼
 P4 (model) WRITE ───────────── section writers in parallel, each given only its claims + evidence
  ▼
 P5 (model+code) CITE ───────── align every sentence-level claim to evidence spans; unsupported → revise/remove
  ▼
 P6 (model) RED-TEAM ────────── seek counter-evidence for key claims; check source quality (E6)
  │                              material findings → targeted mini-wave → re-run P4–P5 for affected sections
  ▼
 P7 [code] RENDER ───────────── report.md · claims.json · bibliography with credibility · methodology note
```

## 3. Phases in detail

### P0 Scope and effort tier
| Tier | Example | Researchers × tool calls (starting point) |
|---|---|---|
| `lookup` | "When was X released?" | 1 agent, ≈3–10 calls (no fan-out) |
| `comparison` | "Compare X and Y for Z" | 2–4 researchers, ≈10–15 calls each |
| `survey` | "State of approaches to Z" | 5–10 researchers, 2+ waves |
| `investigation` | Contested or multi-part questions | 10+ researchers, waves until saturation, red-team |

These starting points come from Anthropic's published scaling rules. They are written into the lead's prompt **and** enforced by code budgets, since without rules early systems over-spawned (50 sub-agents for simple queries). The tiers are tuned by our own evals.

### P1 Plan
- Sub-questions are designed to be **non-overlapping** (with explicit boundaries), because vague division causes duplicated work.
- Each sub-question gets a source strategy: primary sources first (papers, official docs, filings, datasets, standards), then reputable secondary sources; known low-quality source types are listed for avoidance.
- The plan, including today's date, is written to the case file. Searchers get the date explicitly to avoid stale-year query bias.

### P2 Research waves
**Delegation contract (E11)** for each researcher:

```text
ResearchBrief {
  objective, sub_question_id, boundaries (what NOT to cover),
  source_strategy, tools, max_tool_calls, output_schema: Findings, due_tokens: 2000
}
Findings {
  claims: [{ text, evidence: [{ source_id, span_ref, quote }], confidence }],
  sources: [{ id, url, title, type: primary|secondary|tertiary, published?, credibility }],
  leads: string[], dead_ends: string[]
}
```

Researchers in a wave get **distinct angles**, not just distinct sub-questions (e.g. primary data, practitioner accounts, critiques, recent changes), so their reading doesn't overlap (poteto `how`: fan-out explorers with distinct angles, then synthesis).

Researcher behaviour (in the prompt and the tool design): start with short, broad queries, then narrow; read full sources through `fetch` + windowed reading (no raw page dumps in context); extract **verbatim evidence spans** with locators; rate sources.

**Evidence gate in v0 (`verifyEvidence`, code):** a finding enters the graph only if (1) every quote appears in the source it names after normalizing case, whitespace runs and typography only (curly quotes, en/em dashes and spacing around them, non-breaking spaces, the `…` character, zero-width characters, wrapping quote marks, trailing punctuation); letters and digits are never altered, so a changed, added or removed word still fails, and an `...` splice fails unless the source has it; and (2) the quotes pass a **lexical relevance floor** against the claim text (`relevanceProblem`): if the claim names numbers or named entities (mid-sentence capitals, acronyms), at least one must appear in the quotes, and at least 2 of the claim's distinct content terms (stopwords removed, light stemming, negations kept) must appear. There is no coverage ratio, because interpretive claims legitimately add words the quote lacks. This floor catches quotes about something else; it does not catch contradictions, overgeneralization or a wrong version that reuse the quote's words. The model-judge entailment check in P5 is **not built**.

**Claim graph (code):** nodes are claims and sources; edges are `supports`, `contradicts`, `cites`. Claims are clustered by semantic similarity so the same fact from different researchers merges, keeping all evidence. Source **credibility** is a transparent score: source type, author/publisher, recency where relevant, independence from other sources (to avoid citation rings and SEO farms), and corroboration count.

**Gap analysis (lead):** reads the graph summary (not raw findings) and decides the next wave: unanswered sub-questions, claims with only one low-credibility source, contradictions between credible sources, promising leads. It stops at **saturation** (a wave adds no new supported claims to open sub-questions) or at budget.

### P3–P4 Outline and write
- The outline is built from the claim graph: sections map to clusters of supported claims, so writers can't introduce facts that aren't in the graph.
- Section writers run in parallel with only their claims and evidence. Prose quality matters, but writers must keep claim IDs as inline markers for P5.
- Elite: 2 drafts per key section (E1), with a selector choosing by coverage of claims, clarity and faithfulness.

### P5 Cite (citation alignment)
- Split the draft into atomic claims (sentence or clause level).
- For each, retrieve candidate evidence spans from the graph and check **entailment** (model judge with the span text; code verifies the span exists in the fetched source).
- Unsupported claims are revised to what the evidence supports, or removed; the report keeps a `claims.json` mapping claim → spans → sources.

### P6 Red-team (E6)
- A fresh-context reviewer looks for counter-evidence to the 5–10 most load-bearing claims, checks for over-generalisation and missing perspectives, and audits source mix (too reliant on one publisher, too few primary sources).
- Material findings trigger a targeted mini-wave and re-run P4–P5 for affected sections only.

## 4. Case file

```text
ResearchCase {
  question, scope: { assumptions[], boundaries[], tier, date },
  plan: { sub_questions: [{ id, text, boundaries, source_strategy, status }] },
  waves: [{ n, briefs[], findings_refs[], gap_report }],
  graph_ref,                      # claims, sources, edges, credibility (stored as JSONL)
  outline, drafts[], citation_report: { claims_total, supported, revised, removed },
  redteam: { findings[], actions[] },
  report_ref, claims_ref, bibliography_ref
}
```

## 5. Profiles

| Knob | fast | standard | elite |
|---|---|---|---|
| Topology | single agent | lead + 1 wave | lead + iterative waves to saturation |
| Effort tiers | `lookup` only | auto (≤ `survey`) | auto (all tiers) |
| Claim graph | flat source list | graph, no credibility | full graph + credibility + contradiction edges |
| Writing | single pass | outline + single writer | parallel section writers, 2 drafts for key sections |
| Citation alignment | spot-check | all claims | all claims + span verification |
| Red-team | — | — | yes |

## 6. Failure modes

| Failure | Mitigation |
|---|---|
| Over-spawning / runaway cost | Tiered effort rules in prompt + code budgets; lead sees the remaining budget |
| Duplicated research | Non-overlapping sub-questions with boundaries; claim clustering |
| Context bloat in the lead | Researchers return condensed findings; lead reads graph summaries |
| SEO-farm or low-quality sources | Credibility scoring, primary-source preference, independence check; red-team source audit |
| Fabricated or drifting citations | Verbatim spans + entailment check + span existence check in code |
| Premature conclusion | Saturation criterion + open sub-questions tracked in the case file |
| Stale-year query bias | Date in plan and briefs; tool descriptions warn against appending years |
| Prompt injection from web pages | Page content marked untrusted; researchers can only read and extract |

## 7. Eval plan

Following the research-system lesson that small eval sets catch large effects early: start with ~20 representative questions, then grow `research-qa`.

| Metric | Measures |
|---|---|
| Required-fact recall | Completeness against reference facts |
| Citation precision (claims supported by their cited spans) | Faithfulness |
| Unsupported-claim rate in the final report | P5 effectiveness |
| Contradiction surfacing (on questions with known disputes) | Honesty |
| Source quality mix (primary share, independent sources per claim) | Credibility |
| Judge rubric score (accuracy, citations, completeness, source quality, tool efficiency) | Overall; judge calibrated per 06 §4 |
| Cost, tokens, wall-clock | Efficiency per profile |

Stateful runs are graded by **end state** (the report and claims file), not by whether the agent followed a predetermined path.

**Ablations:** −waves (single wave) · −claim graph (flat notes) · −credibility · −citation alignment · −red-team · fixed vs. adaptive effort tiers.

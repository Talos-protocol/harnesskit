# 13 — Memory

Status: **Draft** · Layer: L6 · Owns: memory tiers, write and read paths, snapshots, blackboard · Primitives: `memory/*` (04 §2)

"Memory" is used loosely in agent products. In HarnessKit it means one precise thing: **knowledge that must outlive a context window, a run or a project, stored with provenance, readable under a budget, and versioned so runs stay reproducible.** Anything else (the model's working context, logs) is not memory and is handled elsewhere.

---

## 1. Memory tiers

| Tier | Name | Lifetime | Scope | Stored as | Authoritative source | Example |
|---|---|---|---|---|---|---|
| **M0** | Working context | One model call | One step | The request itself | Context pipeline (02 §6) | Current conversation, tool results |
| **M1** | Run state | One run | One run | Case file (JSON), derived from the journal | Journal (12) | `CodingCase`, `TriageCase`, claim graph |
| **M2** | Task / project progress | Across sessions of one task or project | One workspace | Files in the repo, versioned by git | Git | `features.json`, `progress.md`, plans |
| **M3** | Project knowledge | Long-lived | One repo or team | Reviewed files in the repo | Git + human review | `playbook.md`, `GLOSSARY.md`, ADRs, query playbook, severity rubric, won't-fix log |
| **M4** | Organizational recall | Long-lived, with expiry | Team / org | Indexed store (full-text + vectors) | Memory store, with provenance | Past issues + human labels, resolved incidents, past run summaries, source credibility cache |
| **M5** | Procedural memory | Permanent until removed | Repo | **Code**: lint rules, scripts, checks, tests | Git | "Always run migrations before tests" turned into a check |

Two design decisions follow from this table:

- **Most durable knowledge lives in the repository as reviewable files (M2, M3, M5).** That is what "source-owned" means for memory. You can read it, diff it, review it in a PR and delete it.
- **Only M4 needs a database**, and it holds recall material, not instructions.

M0 is the context window, not memory. M1 is persisted by the durable execution layer, not by the memory layer; the memory layer only reads it at finalize to propose writes.

## 2. The write path

Nothing becomes memory just because an agent said it. Every write goes through one pipeline:

```
 run finishes (or a human corrects a decision)
   │
   ▼  PROPOSE ─ distiller extracts candidate lessons/facts from the case file + trajectory
   │            each with provenance: run_id, journal seq, evidence refs
   ▼  CLASSIFY ─ mechanical? → propose a CHECK (M5)       (E12: structure before notes)
   │             judgement call? → propose a NOTE (M3)
   │             recall item? → propose an INDEX ENTRY (M4)
   ▼  GATE ─ source run verified-successful (or a verified failure analysis)?
   │         quality bar: high-signal, high-frequency or high-impact?
   │         duplicate or contradiction of existing memory? → merge / supersede, keeping history
   │         contains secrets or personal data? → redact or reject
   ▼  COMMIT ─ M5/M3: opened as a diff for human review (never written silently)
   │           M4: written with confidence, expiry and provenance
   ▼  NEW SNAPSHOT  vN → vN+1
```

| Write rule | Why |
|---|---|
| Only from verified runs or human corrections | Prevents unverified claims from becoming "knowledge" |
| Provenance on every item | Every memory can be traced back to the run and evidence that produced it |
| M3/M5 changes are reviewed diffs | Instructions that steer future agents need human approval |
| Supersede, don't overwrite | Old values remain in history; a correction is itself auditable |
| Expiry on M4 items | Facts about systems go stale (ownership, flaky tests, source credibility) |
| Write budget per run | A run can propose at most N items; fewer, stronger lessons win |

## 3. The read path

```
 run starts → open memory snapshot vN (read-only, pinned in the run manifest)
   │
   ├─ PRELOAD (small, fixed budget): M3 files relevant to the harness (playbook sections,
   │   glossary terms in the task, rubric), M2 progress for the workspace
   │
   └─ ON DEMAND: memory tools during phases
        memory_search(scope, query, k) · memory_get(key) · memory_list(prefix)
```

- **Budgeted:** preloaded memory has a token cap (default ~2k tokens); everything else is fetched on demand, as handles first.
- **Ranked:** relevance × recency × confidence × scope proximity (this repo > this team > org).
- **Cited and fenced:** memory content enters the context marked as `memory` with its provenance and treated as data, not instructions, except M3 files, which are reviewed instructions.
- **Never raw transcripts:** past runs are recalled as summaries and case-file excerpts, never as replayed conversations.

## 4. Snapshots and reproducibility

Memory changes over time, which would break reproducibility if runs read "whatever is there now". So:

- Memory is **versioned**. M2/M3/M5 are versioned by git commit; M4 by a monotonically increasing snapshot version with a content hash.
- Each run reads **one pinned snapshot** (recorded in the run manifest, 11 §2). Writes from the run land in the next snapshot, never in the one it is reading.
- Replay (R1) uses the same snapshot, so a replayed run sees exactly the memory the original saw.
- Evals pin memory too: suites run with an empty memory (cold start) and with a fixed memory snapshot, reported separately.

## 5. Multi-agent shared memory (blackboard)

The blackboard is a special M1/M4 hybrid for one orchestration run:

| Property | Rule |
|---|---|
| Typed keys | Decisions, conventions, interface contracts, findings, task claims; each with a schema |
| Ownership | Each key has one owner role; others read only |
| Consistency | Writes are journaled activities, applied in journal order; readers see a consistent snapshot per step |
| Isolation | Lives outside every worktree; never branched |
| Subscriptions | Agents subscribe to the keys their task declares; changes arrive as events, not polling |
| Promotion | At the end of the project, durable decisions can be proposed into M3 (e.g. an ADR) through the normal write path |

## 6. Per-agent memory use

| Agent | Reads | Writes (proposed through §2) |
|---|---|---|
| **Coding** | M3 playbook (commands, conventions, gotchas), glossary, ADRs; M2 `features.json` and progress in long mode; M4 past runs on this repo | M5 checks from repeated failures (e.g. a missing pre-test step); M3 playbook notes; M2 progress |
| **Bug Triage** | M4 past issues with human labels (dedupe + few-shot), resolved incidents; M3 severity rubric, query playbook, won't-fix log; calibration data | M4 decision + any human correction (becomes a labelled example and a calibration point); M3 query playbook entries for decisive queries |
| **Deep Research** | M4 source credibility cache (with expiry); M3 preferred sources for the domain | M4 credibility updates. **Facts from past reports are never reused without re-verification**: they become leads, not claims |
| **Multi-Agent** | Blackboard; M3 conventions and ADRs | Blackboard during the run; ADR proposals at the end |

## 7. Storage backends

| Tier | Local (default) | Team scale |
|---|---|---|
| M2, M3, M5 | Files in the repo (git) | Same |
| M4 | SQLite with full-text search plus a local vector index | Postgres with full-text search and a vector extension (e.g. pgvector), or an external vector store via adapter |
| Blackboard | SQLite in the run store | Postgres (same database as the queue executor) |

Embeddings come from a pluggable `Embedder` adapter (03-style), recorded by model and version in each index entry so indexes can be rebuilt when the embedder changes.

## 8. Safety: poisoning, privacy, deletion

| Risk | Control |
|---|---|
| **Memory poisoning** (a malicious issue or web page plants a "lesson") | Writes only from verified runs; content from untrusted sources is marked and can't become M3/M5 without review; eval gate (§9) |
| Instruction smuggling via recall | M4 recall enters context as fenced data, never as instructions |
| Personal data | Redaction before write; per-field allow-lists for triage data; retention limits per tier |
| Secrets | Rejected at the gate; secret scanners run on every proposed write |
| Right to delete | `harnesskit memory forget <selector>` writes tombstones, removes index entries and rebuilds affected snapshots; deletions are recorded |
| Multi-tenant leakage | Memory stores are scoped per repo/team; cross-scope reads require explicit configuration |
| Stale knowledge | Expiry on M4; periodic pruning job (the `meditate`-style audit); items that keep causing failures get flagged |

## 9. Memory evals

| Eval | Measures |
|---|---|
| Cold vs. warm | Gain on repeated-repository tasks with memory vs. empty memory; no regression on unseen repositories |
| Retrieval quality | Recall@k of the right past issue / lesson on labelled sets |
| **Poisoning resistance** | Inject false lessons and malicious items; they must be rejected at the gate or have no effect on outcomes |
| Staleness | Outcomes when known-stale items are present; expiry must remove them |
| Context cost | Tokens of memory per run vs. benefit |
| Replay fidelity | Replaying with the pinned snapshot reproduces the trajectory exactly |

Memory is on by default only for tiers and agents where it wins these evals (ADR-011).

# Hybrid Claude model mixes in Claude Code

From 2026-12-10, evals run on Claude Code itself (`claude -p` on the owner's
machine, logged in to their own account, no API keys), and an agent can mix
Claude models instead of using one model for every role.

## How a mix is declared

A `cli` agent with `"cli": "claude"` takes a `mix` (see `ModelMix` in
`ts/src/evals/lift/types.ts`). The trial's model is the main (orchestrator)
model; the mix adds the others:

| Field | Claude Code mechanism | Example |
|---|---|---|
| `workers` | `--agents` (custom subagents, each with its own `model`) | Haiku `reader` for bulk reading |
| `advisor` | `--settings '{"advisorModel": …}'` | Sonnet working, Opus advising |
| `effort` | `--effort` | `medium` for every arm |
| `policy` | `--append-system-prompt` | when to delegate or consult |

The mix is added identically in the bare and harnessed conditions, so bare vs
harnessed still differs only by HarnessKit. `models` on an agent limits it to
some of the experiment's models. A hypothesis with `arms` compares two
(agent, condition, model) arms, so a mix can be measured against a single
model on the same tasks.

Each trial records Claude Code's `modelUsage` as `usage.by_model` (tokens and
list-price-equivalent cost per model) and `subagent_stats` as
`usage.subagents`. The analysis reports both per arm, because a mix whose
helpers never run is just a single model.

## Probes (2026-12-10, on this machine)

- Sonnet main + Haiku subagent: both models appear in `modelUsage`; the total
  cost is their sum. Full model IDs work in `--agents` as well as aliases.
- Sonnet main + `advisorModel: opus`: one advisor call cost about $0.15,
  because Opus reads the whole transcript (about 33k input tokens). Advisor
  calls are not free; the cost hypotheses measure them.
- Claude Code makes small background Haiku calls in every session; they show
  up in every arm's cost.

## The pilots

`make_pilot.py` writes `hybrid-pilot-{research,coding}-claude-code.json`:

| Arm | Main model | Helpers | Advisor |
|---|---|---|---|
| `cc-solo` | Opus 5.5, and Sonnet 5.5 | none | none |
| `cc-workers` | Opus 5.5 | Haiku 5.5 reader (+ tester for coding) | none |
| `cc-hybrid` | Sonnet 5.5 | Haiku 5.5 reader (+ tester) | Opus 5.5 |

There are 10 tasks per benchmark, one trial each, in both conditions (80
trials per benchmark). The tasks are picked from MuSiQue (400 sample) and
ClassEval after excluding every task an earlier experiment listed, so the
release-1 holdout and the research holdouts stay unused.

These are pilots. They show cost per arm, whether the main model delegates at
all, and how the mixes fail. A powered comparison needs a freshly plucked
release-2 suite.

Run, after `lift plan` shows every cell ready:

```
node ts/src/evals/cli.ts lift plan evals/experiments/hybrid-pilot-research-claude-code.json
node ts/src/evals/cli.ts lift run  evals/experiments/hybrid-pilot-research-claude-code.json
```

Known gap: research host mode offers only the `pipeline` and `adaptive`
strategies. The `evidence` strategy (the hk-evidence engine) is not exposed
over MCP yet.

## Research pilot results

Run on 2026-12-10, on the owner's Mac (Claude Code 2.1.332, logged in to
their own account). 80/80 trials, 0 errors, $13.93 list-price equivalent.
10 MuSiQue questions, one trial per cell.

| Arm | Bare: registered | HarnessKit: registered | HarnessKit: markers stripped (post hoc) | Cost per trial, bare → HarnessKit |
|---|---|---|---|---|
| Opus 5.5 alone | 7/10 | 5/10 | 7/10 | $0.156 → $0.310 |
| Sonnet 5.5 alone | 6/10 | 4/10 | 6/10 | $0.078 → $0.141 |
| Opus + Haiku helpers | 7/10 | 5/10 | 7/10 | $0.163 → $0.318 |
| Sonnet + Haiku helpers + Opus advisor | 6/10 | 4/10 | 7/10 | $0.093 → $0.135 |

What we learned:

1. **The mixes never ran.** In 40 mix trials, no subagent was spawned and
   the advisor was never called (cc-hybrid used no Opus tokens). An optional
   delegation policy is ignored on tasks this small: a run takes 13–36 s, and
   reading 20 short paragraphs directly is cheaper than briefing a helper.
   Testing a hybrid needs one of two things:
   - routing: the harness itself sends its worker phases to the helper model;
   - tasks heavy enough that delegating pays off: long documents, many
     files, parallel sub-questions.

   The confirmatory comparison H1 is therefore really Sonnet vs Opus (−10
   pts, p = 1, at 0.44× the cost).
2. **The registered harness loss was an extraction bug.** HarnessKit's
   citations gate puts a marker on the Answer line too
   (`March 11, 2011 [c2]`). That failed exact match on 9 correct harnessed
   answers. With the markers stripped (post hoc), HarnessKit equals bare on
   every arm, at about 2× the cost. `cleanAnswer` now strips the markers
   for future runs. The registered numbers stand as recorded.
3. **Sonnet alone cost half as much as Opus**, at 60% vs 70% bare. On 10
   questions that difference is within noise.

Trajectories stay local, in `results/shards-hybrid-research/` (not
committed; the merged trials, grades and results are).

## Routing: HarnessKit hands its smaller-model phases to subagents (pilot 2)

Pilot 1 showed that a model offered helpers by a prompt policy doesn't use
them. HarnessKit now routes the phases itself:

- **The phases.** Recipes already mark some phases with a role besides
  `main`:
  - research's per-sub-question researcher: `worker`;
  - triage's investigation: `worker`;
  - coding's review: `reviewer`.
- **Install.** For Claude Code, `harnesskit init` writes
  `.claude/agents/harnesskit-worker.md` and `harnesskit-reviewer.md`. Their
  models come from `harnesskit.json` (`models.worker`, `models.reviewer`);
  the defaults are Haiku 5.5 and Sonnet 5.5. A non-Claude model gets no
  subagent, and a note says so (see `ts/src/hosts/delegates.ts`).
- **Hand-off.** When the current phase has one of those roles and its
  subagent is installed, `hk_status`, `hk_open` and `hk_submit` return
  `delegate: {role, subagent}`. Their `next` tells the host to call the
  Agent tool with that subagent. The subagent reads the same status, works
  the phase through `hk_call_tool` and submits it. The gates are unchanged.
- **In evals.** `mix.route` installs the subagents in the harnessed
  condition. Arms without it install none, so they stay single-model.

Smoke run (2026-12-10, one MuSiQue question, Sonnet main, worker routed to
Haiku):
- Sonnet delegated the researcher phase once, and Haiku did it.
- Every gate passed and the answer was correct.
- It cost $0.132 in total, of which Haiku was $0.008.

`make_routed.py` registers `hybrid-routed-{research,coding}-claude-code`:

| | Research (MuSiQue) | Coding (ClassEval) |
|---|---|---|
| Fresh tasks (pilot 1's excluded too) | 20 | 10 |
| Trials | 120 | 60 |
| Budget cap | $35 | $60 |

Arms (cells per task: 6):
- Opus and Sonnet alone, each with and without HarnessKit;
- Opus and Sonnet main with HarnessKit and routing.

The confirmatory test is routed Opus vs single-model Opus, both under
HarnessKit. Both pilots are registered and not run.

## Routed research pilot results

Run on 2026-12-10. 120/120 trials, 0 errors, $21.83 list-price equivalent.
20 fresh MuSiQue questions, one trial per cell.

| Arm | Resolved | Cost per trial | Haiku's share | Wall |
|---|---|---|---|---|
| Opus, plain Claude Code | 13/20 | $0.151 | — | 14 s |
| Opus + HarnessKit | **16/20** | $0.301 | — | 36 s |
| Opus + HarnessKit, routed | 14/20 | $0.285 | $0.005 | 45 s |
| Sonnet, plain Claude Code | 13/20 | $0.076 | — | 13 s |
| Sonnet + HarnessKit | 14/20 | $0.135 | — | 27 s |
| Sonnet + HarnessKit, routed | 12/20 | $0.143 | $0.005 | 41 s |

What we learned:

1. **Routing works mechanically.** The worker subagent ran in 20/20 routed
   Opus trials and 18/20 routed Sonnet trials, where pilot 1's optional
   policy got 0/40.
2. **It saves almost nothing on this task.**
   - Routed Opus costs 5% less, and routed Sonnet 6% more.
   - Haiku's whole share is half a cent per question.
   - On a 20-paragraph question, the researcher phase is a small part of
     the work. The main model still pays for planning, writing, the status
     round-trips and the hand-off itself.

   Routing pays only where the routed phases dominate the tokens: long
   documents, many sub-questions, broad code exploration.
3. **Accuracy: routing lost 2 questions per main model and gained none.**
   That is −10 pts (p = 0.5), so not significant. Of the 4 losses:
   - 2 are `14` vs gold `fourteen`, which the official exact match rejects;
   - 1 is a run that stopped to ask the user and never delegated;
   - 1 is a genuine miss on a 4-hop question.
4. **HarnessKit itself helped Opus:** +15 pts over plain Claude Code (3
   questions won, 0 lost, p = 0.125, not significant at n = 20). It helped
   Sonnet by +5 pts. This is the first positive direction for the research
   harness in host mode, after the citation-marker fix. It costs about 2×.

Next:
- Test routing where the routed phase is heavy.
- Look at a number-format tolerant answer check as a secondary metric; the
  official EM stays primary.

## Antigravity pilots (partial, paused by quota)

The Antigravity CLI is `agy` 1.5.27, signed in to the owner's Google
account. Gemini 4 Neon is the main model and Hydrogen the small one (the
`flash` tier). Both pilots stopped when the plan's quota ran out
("Individual quota reached", reset in about 4 h). Refused trials were not
recorded. To resume: rerun the shard commands, then `lift merge` again.

| Arm (HarnessKit unless "plain") | Triage Acc@5 (27/50 recorded) | Triage tokens per trial | Coding pass (33/50 recorded) | Coding tokens per trial |
|---|---|---|---|---|
| Neon, plain | 8/8 | 0.36M | 5/8 | 0.08M |
| Hydrogen, plain | 5/5 | 0.11M | 3/7 | 0.07M |
| Neon | 5/6 | 0.95M | 4/7 | 1.04M |
| Hydrogen | 4/4 | 0.94M | 3/7 | 0.89M |
| Neon, routed | 4/4 | 0.77M Neon + 2.59M Hydrogen | 2/4 | 1.44M Neon + 0.55M Hydrogen |

What the partial data already shows:

1. **Triage on SWE-bench Lite is at ceiling for Gemini 4.** Plain
   Antigravity found the gold file at rank 1 in every trial (13/13). The
   benchmark (2023) is very likely in training data, so it cannot separate
   arms. Triage needs a fresh, uncontaminated set.
2. **Routing's hand-off costs more than it saves.**
   - Triage: on the paired tasks, Neon's tokens fell (1.25M → 0.77M), but the
     Hydrogen subagent used 2.6M doing reproduce. Total tokens rose about
     2.7×, and runs were 2.4× slower.
   - Coding: routing the review lenses *raised* Neon's tokens (1.04M →
     1.44M) and added 0.55M Hydrogen, with 2.5 reviewer spawns per trial.

   Each subagent starts cold. It re-reads the phase (`hk_status` full, the
   skills and the MCP tool list) and redoes context the main model already
   had. Routing pays only when the routed work dwarfs that cold start, or
   when the hand-off carries a compact context pack instead of a cold start.
3. **HarnessKit's own overhead dominates.** On Antigravity it uses 10–13×
   the tokens of a plain run (coding: 0.08M → 1.04M on Neon), with no
   accuracy gain so far. Cutting the harness's fixed context (tool schemas,
   skills, status round-trips) matters more than model routing.

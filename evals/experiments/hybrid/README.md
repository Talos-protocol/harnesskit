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

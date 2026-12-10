"""Write the pre-registrations for the first round of the Rust harness engine (doc 25).

    python3 evals/experiments/engine/make_engine.py

Each experiment runs the same open model on fresh tasks in four cells:

    hk-embedded  bare        the plain TypeScript tool loop (the baseline of every earlier round)
    hk-embedded  harnessed   the current TypeScript adaptive recipe
    hk-engine    bare        the engine's kernel with plain file and shell tools (the `bare` preset)
    hk-engine    harnessed   the engine's preset for the benchmark (answer, locate, solve)

so the engine is compared with the plain loop (the claim), with the recipe it replaces, and
with its own kernel alone (which separates what the loop adds from what the domain layer adds).

Writes evals/experiments/engine-1-{research,triage,coding}-modal.json. Tasks are fresh: every
task an earlier experiment listed or excluded is excluded, the release-1 holdout included.
Three trials per cell, because one trial cannot tell a harness from noise (doc 19).
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_pilot import EXP, seen_ids  # noqa: E402

MODEL = "openai-compatible:modal/Qwen/Qwen3-Coder-30B-A3B-Instruct"
TRIALS = 3


def arm(agent, condition):
    return {"agent": agent, "condition": condition, "model": MODEL}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


def hypotheses(h):
    plain, old = arm("hk-embedded", "bare"), arm("hk-embedded", "harnessed")
    kernel, engine = arm("hk-engine", "bare"), arm("hk-engine", "harnessed")
    return [
        hyp(f"H1-{h}-engine-vs-plain", "With the harness engine the same model resolves more tasks than in a plain tool loop.", plain, engine, "resolve_rate", "greater", True),
        hyp(f"H2-{h}-engine-vs-recipe", "The harness engine resolves a different share of tasks than the TypeScript adaptive recipe it replaces.", old, engine, "resolve_rate", "two-sided"),
        hyp(f"H3-{h}-kernel-vs-plain", "The engine's kernel alone (plain tools, no code index, no front-loaded context, no checks) resolves a different share of tasks than the plain tool loop.", plain, kernel, "resolve_rate", "two-sided"),
        hyp(f"H4-{h}-domain-layer", "The engine's preset resolves more tasks than the engine's kernel alone.", kernel, engine, "resolve_rate", "greater"),
        hyp(f"H5-{h}-tokens", "The harness engine changes mean tokens per task against the plain tool loop.", plain, engine, "tokens", "two-sided"),
        hyp(f"H6-{h}-tokens-vs-recipe", "The harness engine uses fewer tokens per task than the TypeScript adaptive recipe.", old, engine, "tokens", "less"),
    ]


ANALYSIS = {
    "paired_unit": "task",
    "tests": [
        "McNemar's exact test on trial-matched pairs of arms (trial i with trial i). Trials of one task are not independent, so this p-value is optimistic; the interval below is the one to read.",
        "Paired bootstrap over tasks (B=10000, seed 20261210, percentile 95% CI) of the resolve-rate, token and wall-time deltas between arms, trials averaged within a task first.",
    ],
    "bootstrap": {"B": 10000, "seed": 20261210, "level": 0.95},
    "multiple_comparisons": "One confirmatory hypothesis per experiment (engine vs. plain loop); the rest are exploratory and reported unadjusted.",
    "exclusions": "None after registration. A trial the model endpoint refused (HTTP 429, quota) is not recorded and is rerun.",
    "missing_data": "A crash, timeout or empty answer counts as not resolved. Dollar cost is not metered for the self-hosted model; tokens are the cost measure, with cached prompt tokens reported separately.",
    "stopping_rule": "Run every registered cell, or stop at the budget cap and report INCOMPLETE.",
}

SECONDARY = [
    {"name": "pass_hat_3", "definition": "Per arm, the share of tasks resolved in all three trials (reliability), and pass@3, resolved in at least one."},
    {"name": "tokens_delta", "definition": "Paired per-task mean total tokens between arms; uncached prompt tokens reported separately (the engine keeps the prefix stable for the endpoint's cache)."},
    {"name": "wall_s_delta", "definition": "Paired per-task mean wall seconds between arms (grading excluded). Usable only if the GPU is not oversubscribed (doc 18 §5.11)."},
    {"name": "check_health", "definition": "Engine arm only, from the journals and the grades (evals/gates/replay.py): false-rejection rate per check and kind, the share of runs that ended without a result, and the resolve rate by support label (verified, partial, unverified, rejected)."},
    {"name": "loop_assists", "definition": "Engine arms only, from the journals: tool calls coerced or recovered from text, repeated calls blocked, forced finishes, fallbacks used, and context maintenance passes."},
]


def experiment(h, bench, version, split, prefix, n, embedded_recipe, engine_harness, resolved, note, reuse=False):
    me = f"engine-1-{h}-modal"
    # reuse: the benchmark has too few untouched tasks left, so draw from all of it (see the note).
    excl = [] if reuse else seen_ids(prefix, skip=me)
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": f"The Rust harness engine vs. the plain loop and the TypeScript recipe ({h}, open model on Modal)",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": split, "task_selection": {"method": "sha256-salted", "salt": f"engine-1-{h}", "n": n, "exclude": excl}},
        "agents": [
            {"id": "hk-embedded", "kind": "embedded", "recipe": embedded_recipe, "conditions": ["bare", "harnessed"]},
            {"id": "hk-engine", "kind": "engine", "conditions": ["bare", "harnessed"], "engine": {"harness": engine_harness}},
        ],
        "models": [MODEL],
        "trials": TRIALS,
        "seeds": list(range(1, TRIALS + 1)),
        "hypotheses": hypotheses(h),
        "primary_metric": {"name": "resolve_rate_delta", "definition": f"Engine preset (hk-engine harnessed) minus plain loop (hk-embedded bare), per task: the mean over {TRIALS} trials, averaged over {n} tasks. Resolved = {resolved} A crash or timeout counts as not resolved."},
        "secondary_metrics": SECONDARY,
        "sample_size": {
            "tasks": n,
            "trials": TRIALS,
            "justification": f"{n} fresh tasks x 4 cells x {TRIALS} trials = {4 * n * TRIALS} trials. At the measured run-to-run noise (12-29% of tasks flip between identical runs, doc 19) three trials per task roughly halve the variance of a per-task mean; with about 25% discordant tasks the 95% interval on the delta is about +/-{round(100 * 1.96 * (0.25 / n) ** 0.5)} points, so this round can show a large effect and bound a small one. It cannot prove a 5-point lift; that needs several hundred tasks.",
        },
        "analysis": ANALYSIS,
        "budget": {"max_wall_hours": 12},
        "notes": [
            "Same model, same endpoint, same tasks and seeds in every cell. The engine sends a sampling temperature (0.2) and a per-step seed from its model profile; the TypeScript loop sends neither, so the endpoint's default (0.7) applies there. That difference is part of what is being compared and is stated here so it is not mistaken for a confound found later.",
            "The engine arms run the hk-harness binary built into the runner image (evals/modal/app.py); journals use the same event format, so usage and gate events are read by the same code for every arm.",
            "Tasks: salted sha256 order over the whole benchmark. Fewer than ten of its tasks are untouched by earlier experiments, so none are excluded. The engine was not developed against any task or outcome of this benchmark, so earlier runs of other harnesses on these tasks do not leak into its design; both baselines are rerun here. Read the result as development-grade: a release claim for coding needs a fresh task set."
            if reuse
            else f"Tasks: salted sha256 order after excluding the {len(excl)} task ids any earlier experiment on this benchmark listed or excluded.",
            "Do not oversubscribe the GPU: at most 8 shards on one A100 (doc 18 §5.11), or the wall-time data is lost again.",
            note,
        ],
    }


def main():
    out = [
        experiment(
            "research", "musique-ans-400", "musique_ans_v1.0_dev@bdsaglam/22873a40/sample400", "dev", "musique-ans", 60, "research:adaptive", "answer",
            "exact match (EM = 1) of the collected answer against the gold answer or an alias.",
            "The answer preset shows every paragraph of a question in the first message when the corpus fits (20 paragraphs do), ranked by the evidence engine; the plain loop reads sources/ with file tools.",
        ),
        experiment(
            "triage", "swe-bench-lite-loc", "SWE-bench_Lite@6ec7bb89/test/file-localization", "test", "swe-bench-lite-loc", 40, "triage:adaptive", "locate",
            "the top-ranked file is one the gold patch changes (Acc@1). Acc@3 and Acc@5 are reported.",
            "The locate preset fills the reported list to five files from the code index after the model's own files, so Acc@5 has a floor the plain loop lacks; Acc@1 is always the model's first file. SWE-bench Lite is public and old: a strong hosted model is at ceiling on it (hybrid pilots, 2026-12-10); the open model is not.",
        ),
        experiment(
            "coding", "classeval", "ClassEval@fef204b3/stdlib-only", "test", "classeval", 30, "coding:adaptive", "solve",
            "the class's hidden ClassEval unittest suite passes on the work tree.",
            "ClassEval's default harness is multi; both agents run single-agent coding here (the embedded recipe by name, the engine by its solve preset).",
            reuse=True,
        ),
    ]
    for e in out:
        path = os.path.join(EXP, f"{e['id']}.json")
        with open(path, "w") as f:
            json.dump(e, f, indent=2)
            f.write("\n")
        print(f"wrote {os.path.relpath(path)}: {e['benchmark']['task_selection']['n']} tasks, {len(e['benchmark']['task_selection']['exclude'])} excluded")


if __name__ == "__main__":
    main()

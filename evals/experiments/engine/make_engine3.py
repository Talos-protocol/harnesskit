"""Engine-3: the model ladder in Claude Code, on the same 74 tasks as engine-2.

    python3 evals/experiments/engine/make_engine3.py

The question: can Haiku do the cheap work and hand only what it cannot do up to Sonnet and Opus,
so a task gets Opus-level results at a fraction of Opus's cost?

Arms (Claude Code, the owner's login, effort medium, web tools off):

    cc          bare                      Haiku alone; Sonnet alone (the "just use the middle model" answer)
    cc-ladder   ablation:ladder           `harnesskit run --agent claude-code`: haiku → sonnet → opus, each tier
                                          in the harness; a Sonnet reviewer for results no test proves
    cc-ladder   ablation:ladder-no-review the same ladder, moving up only on objective failure (no result,
                                          or the checks reject it)

Opus alone and Haiku in a HarnessKit project come from engine-2 on the same tasks, the same day and
the same Claude Code version; comparisons with them are paired by task in evals/harness/analyze.py
and reported as exploratory.
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_pilot import ANALYSIS, EXP, HAIKU, SONNET, planned_tasks  # noqa: E402

CLAUDE_ARGS = ["--disallowedTools", "WebSearch", "WebFetch"]
MIX = {"effort": "medium"}
LADDER = "ablation:ladder"
NOREV = "ablation:ladder-no-review"


def arm(agent, model, condition):
    return {"agent": agent, "condition": condition, "model": model}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


def make(bench: str) -> dict:
    src = json.load(open(os.path.join(EXP, f"engine2-lift-{bench}-claude-code.json")))
    me = f"engine3-ladder-{bench}-claude-code"
    ids = planned_tasks(os.path.join(EXP, f"engine2-lift-{bench}-claude-code.json"))
    common = {"kind": "cli", "cli": "claude", "extra_args": CLAUDE_ARGS, "mix": MIX}
    harness = next((a.get("harness") for a in src["agents"] if a.get("harness")), None)
    if harness:
        common["harness"] = harness
    agents = [
        {"id": "cc", **common, "conditions": ["bare"], "models": [HAIKU, SONNET]},
        {"id": "cc-ladder", **common, "host_engine": "rust", "conditions": [LADDER, NOREV], "models": [HAIKU]},
    ]
    hyps = [
        hyp(f"H1-{bench}-ladder-vs-haiku", "The ladder resolves more tasks than Haiku alone.", arm("cc", HAIKU, "bare"), arm("cc-ladder", HAIKU, LADDER), "resolve_rate", "greater", True),
        hyp(f"H2-{bench}-ladder-vs-sonnet", "The ladder resolves a different share of tasks than Sonnet alone.", arm("cc", SONNET, "bare"), arm("cc-ladder", HAIKU, LADDER), "resolve_rate", "two-sided"),
        hyp(f"H3-{bench}-review", "The reviewer raises the ladder's resolve rate.", arm("cc-ladder", HAIKU, NOREV), arm("cc-ladder", HAIKU, LADDER), "resolve_rate", "greater"),
        hyp(f"H4-{bench}-ladder-vs-sonnet-cost", "The ladder costs less per task than Sonnet alone.", arm("cc", SONNET, "bare"), arm("cc-ladder", HAIKU, LADDER), "cost_usd", "less"),
        hyp(f"H5-{bench}-review-cost", "The reviewer changes the ladder's cost per task.", arm("cc-ladder", HAIKU, NOREV), arm("cc-ladder", HAIKU, LADDER), "cost_usd", "two-sided"),
    ]
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": f"Engine-3: the model ladder in Claude Code ({bench}), on engine-2's tasks",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {**src["benchmark"], "task_selection": {"method": "list", "ids": ids, "exclude": []}},
        "agents": agents,
        "models": [HAIKU, SONNET],
        "trials": 1,
        "seeds": [1],
        "hypotheses": hyps,
        "primary_metric": {"name": "resolve_rate_delta", "definition": f"cc-ladder ladder minus cc bare on Haiku, per task. {src['primary_metric']['definition'].split(';', 1)[-1].strip()}"},
        "secondary_metrics": [
            {"name": "cost_usd_by_arm", "definition": "Per arm, mean list-price-equivalent USD per trial, summed over every Claude Code session and review the ladder ran."},
            {"name": "ladder_path", "definition": "Per ladder trial: the tiers it ran, where it was accepted, each tier's decision and reason, and whether the review agreed with the grader (from ladder.json)."},
            {"name": "vs_engine2", "definition": "Paired by task with engine-2's Opus alone and Haiku-in-a-HarnessKit-project arms (exploratory, cross-experiment)."},
        ],
        "sample_size": {"tasks": len(ids), "trials": 1, "justification": f"engine-2's {len(ids)} tasks, so its arms pair by task; 4 cells here."},
        "analysis": {**ANALYSIS, "multiple_comparisons": "One confirmatory hypothesis per experiment (H1); the rest are exploratory and reported unadjusted."},
        "budget": {"max_cost_usd": 40, "max_wall_hours": 4},
        "notes": [
            "Runs on the owner's machine with Claude Code logged in to the owner's account. A trial the plan refuses (a usage limit) is not recorded and is rerun.",
            "Ladder arms: the runner sets the workspace up with `harnesskit init --agent claude-code`, then runs `harnesskit run --agent claude-code --harness <preset> --ladder <model>@medium,claude-sonnet-5-5@medium,claude-opus-5-5@medium --verifier claude-sonnet-5-5@medium --no-route` (or `--verifier none`). Each tier is a Claude Code session with the engine as its MCP server; a later tier is told what the earlier ones did and why they were not accepted, and keeps their changes. Routing from project history is off: every task starts in a fresh workspace.",
            "Development-grade: the ladder was built the same day, after engine-2's results.",
        ],
    }


def main():
    for b in ["research", "coding", "triage"]:
        e = make(b)
        path = os.path.join(EXP, f"{e['id']}.json")
        if os.path.exists(path):
            print(f"kept {os.path.relpath(path)} (already registered)")
            continue
        with open(path, "w") as f:
            json.dump(e, f, indent=2)
            f.write("\n")
        print(f"wrote {os.path.relpath(path)}: {len(e['benchmark']['task_selection']['ids'])} tasks")


if __name__ == "__main__":
    main()

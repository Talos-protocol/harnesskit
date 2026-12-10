"""Engine-4: the conductor, a model ladder that learns from the project's own record.

    python3 evals/experiments/engine/make_engine4.py

The question: when the ladder keeps a record of every attempt and learns from it where to start,
how to check a result (a second Haiku run must agree, or a Sonnet review) and when to move up,
does it keep the fixed ladder's accuracy (engine-3) at a lower cost?

Two registrations per benchmark, all Claude Code on the owner's login, effort medium, web off:

    engine4-warmup-<bench>   fresh tasks (none of the 74 test tasks)
        cc/bare                      Haiku alone (the warm-up's baseline)
        cc-ladder/conductor-warmup   the conductor builds its record in a store shared by every trial
                                     of the benchmark; 30% of the results it accepts are audited
    engine4-test-<bench>     the 74 test tasks (engine-3's), run after the warm-up
        cc/bare                      Haiku alone, this round
        cc-ladder/conductor          the same store, learning continues; 10% audited
        cc-ladder/conductor-cold     a fresh store per trial: the conductor decides on its priors alone

The hypotheses compare these arms with engine-3's fixed ladder and single models and engine-2's
Opus on the same tasks, paired by task; they are written in evals/experiments/engine4-PLAN.md
and analysed by evals/harness/analyze_conductor.py.
"""

import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_pilot import EXP, HAIKU  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(EXP))
DATA = os.path.join(ROOT, "evals", "external", "data")
CLAUDE_ARGS = ["--disallowedTools", "WebSearch", "WebFetch"]
MIX = {"effort": "medium"}


def salted(ids, salt):
    return sorted(ids, key=lambda i: hashlib.sha256(f"{salt}:{i}".encode()).hexdigest())


def warmup_ids(bench, test):
    if bench == "research":
        pool = [json.loads(l)["id"] for l in open(os.path.join(DATA, "musique-ans", "tasks.jsonl")) if l.strip()]
        pool = [i for i in pool if i not in test]
        three = [i for i in salted(pool, "engine4-warmup") if i.startswith("3hop")][:13]
        four = [i for i in salted(pool, "engine4-warmup") if i.startswith("4hop")][:7]
        return three + four
    if bench == "triage":
        pool = [json.loads(l)["instance_id"] for l in open(os.path.join(DATA, "swe-bench-lite-loc", "tasks.jsonl")) if l.strip()]
        return salted([i for i in pool if i not in test], "engine4-warmup")[:20]
    pool = sorted(d for d in os.listdir(os.path.join(DATA, "aider-polyglot-python")) if os.path.isdir(os.path.join(DATA, "aider-polyglot-python", d)))
    return [i for i in pool if i not in test]


def arm(agent, condition):
    return {"agent": agent, "condition": condition, "model": HAIKU}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


def make(bench, kind):
    src = json.load(open(os.path.join(EXP, f"engine3-ladder-{bench}-claude-code.json")))
    test = src["benchmark"]["task_selection"]["ids"]
    ids = warmup_ids(bench, set(test)) if kind == "warmup" else test
    conditions = ["ablation:conductor-warmup"] if kind == "warmup" else ["ablation:conductor", "ablation:conductor-cold"]
    harness = next((a.get("harness") for a in src["agents"] if a.get("harness")), None)
    common = {"kind": "cli", "cli": "claude", "extra_args": CLAUDE_ARGS, "mix": MIX}
    if harness:
        common["harness"] = harness
    agents = [
        {"id": "cc", **common, "conditions": ["bare"], "models": [HAIKU]},
        {"id": "cc-ladder", **common, "host_engine": "rust", "conditions": conditions, "models": [HAIKU]},
    ]
    bare = arm("cc", "bare")
    if kind == "warmup":
        hyps = [
            hyp(f"W1-{bench}-conductor-vs-haiku", "During the warm-up, the conductor resolves more tasks than Haiku alone (a sanity check; the plan's hypotheses are in engine4-PLAN.md).", bare, arm("cc-ladder", conditions[0]), "resolve_rate", "greater", True),
            hyp(f"W2-{bench}-conductor-cost", "During the warm-up, the conductor costs more per task than Haiku alone.", bare, arm("cc-ladder", conditions[0]), "cost_usd", "greater"),
        ]
    else:
        hot, cold = arm("cc-ladder", "ablation:conductor"), arm("cc-ladder", "ablation:conductor-cold")
        hyps = [
            hyp(f"T1-{bench}-conductor-vs-haiku", "After the warm-up, the conductor resolves more tasks than Haiku alone.", bare, hot, "resolve_rate", "greater", True),
            hyp(f"T2-{bench}-learning-resolve", "The conductor with the warm-up's record resolves a different share of tasks than without it.", cold, hot, "resolve_rate", "two-sided"),
            hyp(f"T3-{bench}-learning-cost", "The conductor with the warm-up's record costs less per task than without it.", cold, hot, "cost_usd", "less"),
        ]
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": f"engine4-{kind}-{bench}-claude-code",
        "title": f"Engine-4: the conductor ({kind}, {bench})",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {**src["benchmark"], "task_selection": {"method": "list", "ids": ids, "exclude": []}},
        "agents": agents,
        "models": [HAIKU],
        "trials": 1,
        "seeds": [1],
        "hypotheses": hyps,
        "primary_metric": {"name": "resolve_rate_delta", "definition": "Per task, conductor minus Haiku alone; the cross-round hypotheses (against engine-3's fixed ladder and engine-2's Opus) are in evals/experiments/engine4-PLAN.md."},
        "secondary_metrics": [{"name": "conductor_record", "definition": "Per trial: the conductor's start tier, each decision with its expected values, checks run, audits, labels, lessons given and saved (from ladder.json)."}],
        "sample_size": {"tasks": len(ids), "trials": 1, "justification": "warm-up: the fresh tasks the benchmark has left after engine-3's (all of Polyglot's), enough for the conductor's record" if kind == "warmup" else "engine-3's tasks, so every arm pairs by task with engine-3 and engine-2."},
        "analysis": src["analysis"],
        "budget": {"max_cost_usd": 30, "max_wall_hours": 4},
        "notes": [
            "Runs on the owner's machine with Claude Code logged in to the owner's account. A trial the plan refuses (a usage limit) is not recorded and is rerun.",
            "Conductor arms: `harnesskit run --agent claude-code --harness <preset> --ladder <model>@medium,claude-sonnet-5-5@medium,claude-opus-5-5@medium --verifier claude-sonnet-5-5@medium --audit 0.3|0.1`, with routing and learning on. The warm-up and conductor arms point the project's memory at one store per benchmark (HK_EVAL_EXPERIENCE_DIR/<preset>); the cold arm keeps each workspace's own.",
            "Development-grade: the conductor was built the same day, after engine-3's results.",
        ],
    }


if __name__ == "__main__":
    for bench in ["research", "coding", "triage"]:
        for kind in ["warmup", "test"]:
            e = make(bench, kind)
            path = os.path.join(EXP, f"{e['id']}.json")
            json.dump(e, open(path, "w"), indent=2)
            open(path, "a").write("\n")
            print(path, len(e["benchmark"]["task_selection"]["ids"]), "tasks")

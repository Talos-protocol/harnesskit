"""Engine-5: phase 2's gate. The conductor with phases 1 and 2 built, on engine-4's tasks.

    python3 evals/experiments/engine/make_engine5.py

Two registrations per benchmark, Claude Code on the owner's login, effort medium, web off:

    engine5-warmup-<bench>   engine-4's warm-up tasks (none of the 74), one run
        cc/bare                      Haiku alone
        cc-ladder/conductor-warmup   a fresh record, built with the new engine (round 4's record holds
                                     the code labels phase 1 fixed); 30% of accepted results audited
    engine5-test-<bench>     engine-3's 74 tasks, seeds 1 to 3
        cc/bare                      Haiku alone, each seed
        cc-ladder/conductor          each seed learns in its own copy of the warm-up's record
                                     (HK_EVAL_EXPERIENCE_SEEDED=1); 10% audited

The gate and the other hypotheses are in evals/experiments/engine5-PLAN.md; analysis:
evals/harness/analyze_engine5.py.
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_pilot import EXP  # noqa: E402
import make_engine4 as e4  # noqa: E402


def make(bench, kind):
    e = e4.make(bench, kind)
    e["id"] = e["id"].replace("engine4-", "engine5-")
    e["title"] = e["title"].replace("Engine-4: the conductor", "Engine-5: the conductor after phase 2")
    if kind == "test":
        e["agents"][1]["conditions"] = ["ablation:conductor"]
        e["seeds"] = [1, 2, 3]
        e["trials"] = 3
        e["sample_size"] = {"tasks": len(e["benchmark"]["task_selection"]["ids"]), "trials": 3, "justification": "engine-3's tasks, three seeds so the gate is judged on a mean with its variance."}
        bare = {"agent": "cc", "condition": "bare", "model": e4.HAIKU}
        hot = {"agent": "cc-ladder", "condition": "ablation:conductor", "model": e4.HAIKU}
        e["hypotheses"] = [
            e4.hyp(f"T1-{bench}-conductor-vs-haiku", "The conductor resolves more tasks than Haiku alone (same round).", bare, hot, "resolve_rate", "greater", True),
            e4.hyp(f"T2-{bench}-conductor-cost", "The conductor costs more per task than Haiku alone (same round).", bare, hot, "cost_usd", "greater"),
        ]
        e["primary_metric"] = {"name": "gate", "definition": "Pooled over the 74 tasks and 3 seeds: resolve rate non-inferior to Opus alone (engine-2) with a 10-point margin, and mean cost per task at most 60% of Opus alone's ($0.0895). See engine5-PLAN.md."}
    e["registered_at"] = "2026-12-10"
    e["notes"][1] = "Conductor arms: `harnesskit run --agent claude-code --harness <preset> --ladder <model>@medium,claude-sonnet-5-5@medium,claude-opus-5-5@medium --verifier claude-sonnet-5-5@medium --audit 0.3|0.1`, learning, routing, retries with advice, the consult tool and sandboxed tiers on (the defaults after phase 2)."
    return e


if __name__ == "__main__":
    for bench in ["research", "coding", "triage"]:
        for kind in ["warmup", "test"]:
            e = make(bench, kind)
            path = os.path.join(EXP, f"{e['id']}.json")
            json.dump(e, open(path, "w"), indent=2)
            open(path, "a").write("\n")
            print(path, len(e["benchmark"]["task_selection"]["ids"]), "tasks", e["seeds"])

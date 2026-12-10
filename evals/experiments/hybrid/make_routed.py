"""Write the routed-hybrid pilot pre-registrations (Claude Code; HarnessKit routes its own phases).

    python3 evals/experiments/hybrid/make_routed.py

Pilot 1 (make_pilot.py) offered helpers and an advisor through a prompt policy, and
the main model never used them. Here HarnessKit itself hands its smaller-model
phases to Claude Code subagents: research's per-sub-question researcher and
triage's investigation (role "worker") to Haiku, coding's review (role
"reviewer") to Sonnet. The server says so in hk_status (`delegate`). The
single-model arms install no subagents, so every phase stays on their main model.

Writes evals/experiments/hybrid-routed-{research,coding}-claude-code.json. Tasks
are fresh: every task an earlier experiment listed or excluded is excluded,
pilot 1's included.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_pilot import ANALYSIS, EXP, HAIKU, OPUS, SONNET, json, seen_ids  # noqa: E402

ROUTE = {"worker": HAIKU, "reviewer": SONNET}


def agents(extra, harness=None):
    common = {"kind": "cli", "cli": "claude", "extra_args": extra}
    if harness:
        common["harness"] = harness
    return [
        {"id": "cc-solo", **common, "conditions": ["bare", "harnessed"], "models": [OPUS, SONNET], "mix": {"effort": "medium"}},
        # No bare arm: it would repeat cc-solo's bare arm exactly (routing exists only inside HarnessKit).
        {"id": "cc-routed", **common, "conditions": ["harnessed"], "models": [OPUS, SONNET], "mix": {"effort": "medium", "route": ROUTE}},
    ]


def arm(agent, model, condition="harnessed"):
    return {"agent": agent, "condition": condition, "model": model}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


def hypotheses(h):
    return [
        hyp(f"H1-{h}-routed-opus", "With Opus as the main model, routing HarnessKit's smaller-model phases to Haiku/Sonnet subagents resolves a different share of tasks than running every phase on Opus.", arm("cc-solo", OPUS), arm("cc-routed", OPUS), "resolve_rate", "two-sided", True),
        hyp(f"H2-{h}-routed-opus-cost", "Routing lowers the cost per task with Opus as the main model.", arm("cc-solo", OPUS), arm("cc-routed", OPUS), "cost_usd", "less"),
        hyp(f"H3-{h}-routed-sonnet", "With Sonnet as the main model, routing resolves a different share of tasks than running every phase on Sonnet.", arm("cc-solo", SONNET), arm("cc-routed", SONNET), "resolve_rate", "two-sided"),
        hyp(f"H4-{h}-routed-sonnet-cost", "Routing lowers the cost per task with Sonnet as the main model.", arm("cc-solo", SONNET), arm("cc-routed", SONNET), "cost_usd", "less"),
        hyp(f"H5-{h}-routed-opus-vs-plain-opus", "Opus with HarnessKit and routing resolves more tasks than Opus in plain Claude Code.", arm("cc-solo", OPUS, "bare"), arm("cc-routed", OPUS), "resolve_rate", "greater"),
        hyp(f"H6-{h}-routed-sonnet-vs-plain-opus", "Sonnet with HarnessKit and routing resolves a different share of tasks than Opus in plain Claude Code.", arm("cc-solo", OPUS, "bare"), arm("cc-routed", SONNET), "resolve_rate", "two-sided"),
        hyp(f"H7-{h}-routed-sonnet-vs-plain-opus-cost", "Sonnet with HarnessKit and routing costs less per task than Opus in plain Claude Code.", arm("cc-solo", OPUS, "bare"), arm("cc-routed", SONNET), "cost_usd", "less"),
        {"id": f"H8-{h}-lift-solo", "statement": "With one model, HarnessKit resolves more tasks than Claude Code without it.", "agent": "cc-solo", "compare": ["bare", "harnessed"], "metric": "resolve_rate", "direction": "greater", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": False},
    ]


SECONDARY = [
    {"name": "delegation", "definition": "Per arm, subagents spawned per trial by type (subagent_stats) and the share of routed trials that delegated every routed phase (from the harness journal and spawn counts). A routed arm that never delegates is a single-model arm in practice."},
    {"name": "cost_usd_by_model", "definition": "Per arm, mean list-price-equivalent USD per trial for each model (modelUsage)."},
    {"name": "wall_s_delta", "definition": "Paired per-task mean wall seconds between arms (grading excluded)."},
    {"name": "tokens_delta", "definition": "Paired per-task mean total tokens between arms."},
]


def experiment(h, bench, version, prefix, n, salt, harness, budget, resolved, routed_phases, note):
    me = f"hybrid-routed-{h}-claude-code"
    excl = seen_ids(prefix, skip=me)
    cells = 6
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": f"HarnessKit routes its smaller-model phases to Claude Code subagents ({h}, pilot 2)",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": "dev", "task_selection": {"method": "sha256-salted", "salt": salt, "n": n, "exclude": excl}},
        "agents": agents(["--disallowedTools", "WebSearch", "WebFetch"], harness),
        "models": [OPUS, SONNET],
        "trials": 1,
        "seeds": [1],
        "hypotheses": hypotheses(h),
        "primary_metric": {"name": "resolve_rate_delta", "definition": f"Routed (cc-routed) minus single-model (cc-solo), both harnessed, Opus main, per task over {n} tasks, one trial each. Resolved = {resolved} A crash or timeout counts as not resolved."},
        "secondary_metrics": SECONDARY,
        "sample_size": {"tasks": n, "trials": 1, "justification": f"Pilot. {n} tasks x {cells} cells (cc-solo bare and harnessed on Opus and Sonnet; cc-routed harnessed on Opus and Sonnet) = {cells * n} trials. It shows whether routing happens, what it saves and whether accuracy holds, to size a powered round on a freshly plucked release-2 suite."},
        "analysis": {**ANALYSIS, "tests": [ANALYSIS["tests"][0].replace("hybrid-vs-Opus", "routed-vs-Opus"), ANALYSIS["tests"][1]]},
        "budget": budget,
        "notes": [
            "Runs on the owner's machine with Claude Code logged in to their own account (no API keys). Costs are Claude Code's list-price equivalents; the plan's usage limits are the real constraint.",
            f"Routing: the harnessed cc-routed arm installs .claude/agents/harnesskit-worker.md (Haiku 5.5) and harnesskit-reviewer.md (Sonnet 5.5), as `harnesskit init` does from harnesskit.json; hk_status then tells the host to hand {routed_phases} to them. cc-solo installs none. No prompt policy, no advisor.",
            "Same effort (medium), disallowed tools and prompt in every arm. The answer extractor strips citation markers (cleanAnswer), the fix found in pilot 1.",
            f"Tasks: salted sha256 order after excluding the {len(excl)} task ids any earlier experiment on this benchmark listed, pilot 1 included.",
            note,
        ],
    }


def main():
    research = experiment(
        "research", "musique-ans-400", "musique_ans_v1.0_dev@bdsaglam/22873a40/sample400", "musique-ans", 20, "hybrid-routed-1-research",
        None, {"max_cost_usd": 35, "max_wall_hours": 8},
        "exact match (EM = 1) of the collected answer against the gold answer or an alias.",
        "research's per-sub-question researcher phases (role worker)",
        "Host-mode research runs the pipeline strategy: plan (main), one researcher phase per sub-question (worker, routed), write (main). Smoke run 2026-12-10: Sonnet main delegated the researcher phase to Haiku, gates passed, answer correct, $0.132 (Haiku $0.008).",
    )
    coding = experiment(
        "coding", "classeval", "ClassEval@fef204b3/stdlib-only", "classeval", 10, "hybrid-routed-1-coding",
        {"name": "coding", "input": {}}, {"max_cost_usd": 60, "max_wall_hours": 10},
        "the class's hidden ClassEval unittest suite passes on the work tree.",
        "coding's review phase (role reviewer)",
        "ClassEval opens the coding harness (agent harness override). Only its review phase is routed; with Sonnet as the main model the reviewer is Sonnet too, so routing changes little there by design.",
    )
    for e in (research, coding):
        path = os.path.join(EXP, f"{e['id']}.json")
        with open(path, "w") as f:
            json.dump(e, f, indent=1, ensure_ascii=False)
            f.write("\n")
        print(path, len(e["benchmark"]["task_selection"]["exclude"]), "excluded")


if __name__ == "__main__":
    main()

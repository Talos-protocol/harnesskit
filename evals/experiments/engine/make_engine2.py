"""Suite 1 of the engine-2 evals: benchmark lift on the current engine, inside Claude Code.

    python3 evals/experiments/engine/make_engine2.py

Three public benchmarks (research, coding, triage). Arms, all Claude Code with the user's own
login, effort medium, web tools off:

    cc        bare                        Haiku alone, and Opus alone (the ceiling)
    cc-hk     harnessed                   Haiku in a project set up by `harnesskit init --agent claude-code`:
                                          the engine's MCP server, native hooks, shared memory and board
    cc-hk     ablation:no-shared-memory   the same with `[memory] mode = "run"`: no memory or board tools
    cc-hk     ablation:starter-skills     the same plus `init --starter-skills`

The questions: does the engine lift a cheap model (H1) and how far toward Opus (H2); do the seven
memory and board tools cost the single-agent case anything (H3); do the starter skills help (H4);
what does it cost (H5, H6).

Development-grade: the engine and its skills were written by people who saw earlier rounds of these
benchmarks. Never overwrites an existing registration (a registered file is locked by its hash).
"""

import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_pilot import ANALYSIS, EXP, HAIKU, OPUS  # noqa: E402

KIT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
DATA = os.path.join(KIT, "evals", "external", "data")
CLAUDE_ARGS = ["--disallowedTools", "WebSearch", "WebFetch"]
MIX = {"effort": "medium"}
HK = "harnessed"
NOMEM = "ablation:no-shared-memory"
SKILLS = "ablation:starter-skills"


def arm(agent, model, condition):
    return {"agent": agent, "condition": condition, "model": model}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


def agents(harness=None):
    common = {"kind": "cli", "cli": "claude", "extra_args": CLAUDE_ARGS, "mix": MIX}
    if harness:
        common["harness"] = harness
    return [
        {"id": "cc", **common, "conditions": ["bare"], "models": [HAIKU, OPUS]},
        {"id": "cc-hk", **common, "host_engine": "rust", "conditions": [HK, NOMEM, SKILLS], "models": [HAIKU]},
    ]


def hypotheses(h):
    return [
        hyp(f"H1-{h}-lift", "Haiku in a HarnessKit project resolves more tasks than Haiku alone.", arm("cc", HAIKU, "bare"), arm("cc-hk", HAIKU, HK), "resolve_rate", "greater", True),
        hyp(f"H2-{h}-gap", "Haiku in a HarnessKit project resolves a different share of tasks than Opus alone.", arm("cc", OPUS, "bare"), arm("cc-hk", HAIKU, HK), "resolve_rate", "two-sided"),
        hyp(f"H3-{h}-shared-tools", "Turning off shared memory (and its seven tools) changes the resolve rate of a single agent.", arm("cc-hk", HAIKU, HK), arm("cc-hk", HAIKU, NOMEM), "resolve_rate", "two-sided"),
        hyp(f"H4-{h}-skills", "The starter skills raise the resolve rate.", arm("cc-hk", HAIKU, HK), arm("cc-hk", HAIKU, SKILLS), "resolve_rate", "greater"),
        hyp(f"H5-{h}-overhead", "Haiku in a HarnessKit project costs a different amount per task than Haiku alone.", arm("cc", HAIKU, "bare"), arm("cc-hk", HAIKU, HK), "cost_usd", "two-sided"),
        hyp(f"H6-{h}-vs-opus-cost", "Haiku in a HarnessKit project costs less per task than Opus alone.", arm("cc", OPUS, "bare"), arm("cc-hk", HAIKU, HK), "cost_usd", "less"),
    ]


SECONDARY = [
    {"name": "cost_usd_by_arm", "definition": "Per arm, mean list-price-equivalent USD per trial (Claude Code's total_cost_usd)."},
    {"name": "tokens_delta", "definition": "Paired per-task mean total tokens between arms."},
    {"name": "wall_s_delta", "definition": "Paired per-task mean wall seconds between arms (grading excluded)."},
    {"name": "engine_use", "definition": "From each trial's event stream: whether hk_start was called, calls to the engine's tools by kind (work tools, memory, board, skill_read), native hook refusals, and submissions and their verdicts from the engine's journal."},
]


def base(me, title, bench, version, split, sel, harness, primary, justification, budget, notes):
    n = sel.get("n") or len(sel.get("ids", []))
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": title,
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": split, "task_selection": sel},
        "agents": agents(harness),
        "models": [HAIKU, OPUS],
        "trials": 1,
        "seeds": [1],
        "hypotheses": hypotheses(me.split("-")[2]),
        "primary_metric": {"name": "resolve_rate_delta", "definition": primary},
        "secondary_metrics": SECONDARY,
        "sample_size": {"tasks": n, "trials": 1, "justification": justification},
        "analysis": {**ANALYSIS, "multiple_comparisons": "One confirmatory hypothesis per experiment (H1); the rest are exploratory and reported unadjusted."},
        "budget": budget,
        "notes": [
            "Runs on the owner's machine with Claude Code logged in to the owner's account. A trial the plan refuses (a usage limit) is not recorded and is rerun.",
            "Harnessed arms: the runner runs `harnesskit init --agent claude-code --launcher <binary>` in the task workspace (config, native hooks, shared memory and board) and starts `harnesskit mcp --harness <preset>` as Claude Code's only MCP server, with the task file and the trial's run id. The prompt adds one line: call hk_start first and finish with the harness's finish tool.",
            "Development-grade: the engine and its starter skills were written after earlier rounds on these benchmarks.",
        ] + notes,
    }


def research():
    me = "engine2-lift-research-claude-code"
    rows = [json.loads(l) for l in open(os.path.join(DATA, "musique-ans", "tasks.jsonl"))]
    hard = [r["id"] for r in rows if r["id"].startswith(("3hop", "4hop"))]
    order = sorted(hard, key=lambda i: hashlib.sha256(f"{me}|{i}".encode()).hexdigest())[:30]
    sel = {"method": "list", "ids": order, "exclude": []}
    return base(me, "Engine-2 lift, research: 3- and 4-hop MuSiQue in Claude Code", "musique-ans-400", "musique_ans_v1.0_dev@bdsaglam/22873a40/sample400", "dev", sel, None,
                "cc-hk harnessed minus cc bare on Haiku, per question; resolved = exact match against the gold answer or an alias.",
                "30 3- and 4-hop questions x 5 cells = 150 trials: the hops where earlier rounds saw room for a harness; one trial per cell, a pilot-sized round.",
                {"max_cost_usd": 40, "max_wall_hours": 4}, ["Tasks: the 3- and 4-hop questions of the 400 sample in salted sha256 order, first 30."])


def coding():
    me = "engine2-lift-coding-claude-code"
    sel = {"method": "sha256-salted", "salt": me, "n": 20, "exclude": []}
    return base(me, "Engine-2 lift, coding: Aider Polyglot (Python) in Claude Code", "aider-polyglot-python", "polyglot-benchmark@7e0611e/python", "test", sel, {"name": "coding", "input": {}},
                "cc-hk harnessed minus cc bare on Haiku, per exercise; resolved = the exercise's hidden unittest suite passes.",
                "20 of the 34 exercises x 5 cells = 100 trials.",
                {"max_cost_usd": 40, "max_wall_hours": 4}, ["The tests are hidden until grading, so the solve preset's checks are limited to 'a change exists' and 'the files parse' here."])


def triage():
    me = "engine2-lift-triage-claude-code"
    sel = {"method": "sha256-salted", "salt": me, "n": 24, "exclude": []}
    return base(me, "Engine-2 lift, triage: SWE-bench Lite file localization in Claude Code", "swe-bench-lite-loc", "SWE-bench_Lite@6ec7bb89/test/file-localization", "test", sel, None,
                "cc-hk harnessed minus cc bare on Haiku, per issue; resolved = the top-ranked file is one the gold patch changes (Acc@1).",
                "24 issues x 5 cells = 120 trials.",
                {"max_cost_usd": 40, "max_wall_hours": 4}, [])


def main():
    for e in [research(), coding(), triage()]:
        path = os.path.join(EXP, f"{e['id']}.json")
        if os.path.exists(path):
            print(f"kept {os.path.relpath(path)} (already registered)")
            continue
        with open(path, "w") as f:
            json.dump(e, f, indent=2)
            f.write("\n")
        print(f"wrote {os.path.relpath(path)}")


if __name__ == "__main__":
    main()

"""Write the triage round and the "gap" rounds for the Rust harness engine (doc 25 §12).

    python3 evals/experiments/engine/make_gaps.py

Triage (engine-host-1-triage-{claude-code,codex}): SWE-bench Lite file localization in the same
arms as the research and coding host rounds.

Gap rounds (engine-gap-1-*-claude-code): tasks hard enough that a light model alone falls below
a heavy one, so a harness has room to close the gap. Difficulty is chosen by a property of the
task fixed in advance (hop count; a harder benchmark), never by which tasks a light model failed
in an earlier run: tasks picked for a recorded failure regress toward the mean on a rerun, which
would flatter any harness. Arms: Haiku and Sonnet, each alone and with the Rust engine, and Opus
alone. The TypeScript harness is left out of these rounds to spend the plan's usage on the
question they ask. Several trials per task.

Never overwrites an existing registration: a registered experiment's file is locked by its hash.
"""

import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_hosts import ANALYSIS, CLAUDE_ARGS, MIX, SECONDARY, arm, claude_agents, claude_hypotheses, codex_agents, codex_hypotheses, hyp  # noqa: E402
from make_pilot import EXP, HAIKU, OPUS, SONNET, planned_tasks, seen_ids  # noqa: E402

KIT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
DATA = os.path.join(KIT, "evals", "external", "data")
CODEX_MODEL = "openai:gpt-5.6-sol"

COMMON_NOTES = [
    "Runs on the owner's machine with the CLI logged in to the owner's own account (no API keys). A trial the plan refuses (a usage limit) is not recorded and is rerun; the round stops and resumes with the same command.",
    "The Rust arm starts `hk-harness mcp --harness <preset>` as the CLI's only MCP server, with the task file and the trial's run id; the prompt adds one line: call hk_start first, finish with the harness's finish tool. The agent keeps its own tools.",
]


def base(me, title, bench, version, split, selection, agents, models, trials, hyps, primary, justification, budget, notes):
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": title,
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": split, "task_selection": selection},
        "agents": agents,
        "models": models,
        "trials": trials,
        "seeds": list(range(1, trials + 1)),
        "hypotheses": hyps,
        "primary_metric": {"name": "resolve_rate_delta", "definition": primary},
        "secondary_metrics": SECONDARY,
        "sample_size": {"tasks": selection.get("n") or len(selection.get("ids", [])), "trials": trials, "justification": justification},
        "analysis": {**ANALYSIS, "multiple_comparisons": "One confirmatory hypothesis per experiment (the engine vs. the light model alone); the rest are exploratory and reported unadjusted."},
        "budget": budget,
        "notes": COMMON_NOTES + notes,
    }


TRIAGE = ("swe-bench-lite-loc", "SWE-bench_Lite@6ec7bb89/test/file-localization", "test")
TRIAGE_RESOLVED = "Resolved = the top-ranked file is one the gold patch changes (Acc@1); Acc@3 and Acc@5 are reported. The Rust arm's list is the model's own files first, then the code index's, five in all, so Acc@5 has a floor the other arms lack; Acc@1 is always the model's first file."


def triage():
    me = "engine-host-1-triage-claude-code"
    n = 20
    excl = seen_ids("swe-bench-lite-loc", skip=me)
    sel = {"method": "sha256-salted", "salt": me, "n": n, "exclude": excl}
    primary = f"Haiku with the Rust engine (cc-rust) minus Haiku alone (cc bare), per task over {n} issues, one trial each. {TRIAGE_RESOLVED}"
    return base(
        me, "The Rust harness engine inside Claude Code (triage): light models alone and with the engine, against Opus alone",
        *TRIAGE, sel, gap_agents(), [HAIKU, SONNET, OPUS], 1, gap_hypotheses("triage"), primary,
        f"Pilot: {n} fresh issues x 5 cells = {n * 5} trials, one trial each, like the research and coding host rounds.",
        {"max_cost_usd": 30, "max_wall_hours": 8},
        [
            "Rust arm: the locate preset (read-only workspace, no shell; the code index's ranking in the first message; reported paths resolved to real files and written to localization.json). No TypeScript arm and no Codex: the owner's choice (2026-12-10), to spend the plan's usage on the light-vs-heavy question.",
            "SWE-bench Lite is public and old; a strong hosted model was at ceiling on it in an earlier pilot (Gemini 4, 13/13). The light models may not be.",
            f"Tasks: salted sha256 order after excluding the {len(excl)} issue ids any earlier experiment listed or excluded.",
        ],
    )


def gap_agents(harness=None):
    common = {"kind": "cli", "cli": "claude", "extra_args": CLAUDE_ARGS, "mix": MIX}
    if harness:
        common["harness"] = harness
    return [
        {"id": "cc", **common, "conditions": ["bare"], "models": [HAIKU, SONNET]},
        {"id": "cc-rust", **common, "host_engine": "rust", "conditions": ["harnessed"], "models": [HAIKU, SONNET]},
        {"id": "cc-opus", **common, "conditions": ["bare"], "models": [OPUS]},
    ]


def gap_hypotheses(h):
    return [
        hyp(f"H1-{h}-haiku-rust-vs-plain", "Haiku with the Rust engine resolves more tasks than Haiku alone.", arm("cc", HAIKU, "bare"), arm("cc-rust", HAIKU), "resolve_rate", "greater", True),
        hyp(f"H2-{h}-the-gap", "Haiku alone resolves fewer tasks than Opus alone (the gap these tasks were chosen to show).", arm("cc-opus", OPUS, "bare"), arm("cc", HAIKU, "bare"), "resolve_rate", "less"),
        hyp(f"H3-{h}-haiku-rust-vs-opus", "Haiku with the Rust engine resolves a different share of tasks than Opus alone.", arm("cc-opus", OPUS, "bare"), arm("cc-rust", HAIKU), "resolve_rate", "two-sided"),
        hyp(f"H4-{h}-sonnet-rust-vs-plain", "Sonnet with the Rust engine resolves more tasks than Sonnet alone.", arm("cc", SONNET, "bare"), arm("cc-rust", SONNET), "resolve_rate", "greater"),
        hyp(f"H5-{h}-sonnet-rust-vs-opus", "Sonnet with the Rust engine resolves a different share of tasks than Opus alone.", arm("cc-opus", OPUS, "bare"), arm("cc-rust", SONNET), "resolve_rate", "two-sided"),
        hyp(f"H6-{h}-haiku-rust-vs-opus-cost", "Haiku with the Rust engine costs less per task than Opus alone.", arm("cc-opus", OPUS, "bare"), arm("cc-rust", HAIKU), "cost_usd", "less"),
    ]


def research_hard():
    me = "engine-gap-1-research-hard-claude-code"
    n, trials = 24, 3
    rows = [json.loads(l) for l in open(os.path.join(DATA, "musique-ans", "tasks.jsonl"))]
    # Fresh 3- and 4-hop questions are nearly used up (4 left in the 400 sample), so the pool is every
    # 3- and 4-hop question except those of the host rounds running alongside this one.
    seen = set()
    for f in ("engine-host-1-research-claude-code", "engine-host-1-research-codex"):
        seen.update(planned_tasks(os.path.join(EXP, f + ".json")))
    hard = [r["id"] for r in rows if r["id"].startswith(("3hop", "4hop")) and r["id"] not in seen]
    order = sorted(hard, key=lambda i: hashlib.sha256(f"{me}|{i}".encode()).hexdigest())
    # Keep the benchmark's own 3-hop / 4-hop mix: two thirds 3-hop, one third 4-hop.
    three = [i for i in order if i.startswith("3hop")][: n * 2 // 3]
    four = [i for i in order if i.startswith("4hop")][: n - len(three)]
    ids = sorted(three + four, key=lambda i: hashlib.sha256(f"{me}|{i}".encode()).hexdigest())
    sel = {"method": "list", "ids": ids, "exclude": []}
    return base(
        me, "Gap round, research: 3- and 4-hop MuSiQue questions, light models alone and with the Rust engine, against Opus alone (Claude Code)",
        "musique-ans-400", "musique_ans_v1.0_dev@bdsaglam/22873a40/sample400", "dev", sel, gap_agents(), [HAIKU, SONNET, OPUS], trials, gap_hypotheses("research-hard"),
        f"Haiku with the Rust engine (cc-rust) minus Haiku alone (cc bare), per question: the mean over {trials} trials, averaged over {len(ids)} questions. Resolved = exact match (EM = 1) against the gold answer or an alias.",
        f"{len(ids)} fresh questions ({len(three)} 3-hop, {len(four)} 4-hop) x 5 cells x {trials} trials = {len(ids) * 5 * trials} trials. Earlier rounds found the most room for a harness on 3- and 4-hop questions (doc 24 §7); several trials per question because one trial cannot separate a harness from noise (doc 19).",
        {"max_cost_usd": 60, "max_wall_hours": 10},
        [
            f"Tasks: from the {len(hard)} 3- and 4-hop questions of the 400-question sample not in the running host rounds, in salted sha256 order, {len(three)} 3-hop and {len(four)} 4-hop. Chosen by hop count, a property fixed before any run, not by earlier outcomes.",
            "Development-grade: earlier rounds of the TypeScript research harness ran some of these questions, and the Rust answer preset was designed after those rounds (doc 24). Every arm here is new on them, and the paired comparison is between arms run now; a release claim needs questions no harness has seen.",
        ],
    )


def coding_polyglot():
    me = "engine-gap-1-coding-polyglot-claude-code"
    trials = 2
    sel = {"method": "all", "exclude": [], "n": 34}
    return base(
        me, "Gap round, coding: Aider Polyglot (Python), light models alone and with the Rust engine, against Opus alone (Claude Code)",
        "aider-polyglot-python", "polyglot-benchmark@7e0611e/python", "test", sel, gap_agents({"name": "coding", "input": {}}), [HAIKU, SONNET, OPUS], trials, gap_hypotheses("polyglot"),
        f"Haiku with the Rust engine (cc-rust) minus Haiku alone (cc bare), per exercise: the mean over {trials} trials, averaged over the 34 exercises. Resolved = the exercise's hidden unittest suite passes.",
        f"All 34 Python exercises x 5 cells x {trials} trials = {34 * 5 * trials} trials. Polyglot exercises are harder than ClassEval classes and are graded by hidden tests; the harness sees only the instructions and the stub.",
        {"max_cost_usd": 80, "max_wall_hours": 12},
        [
            "Polyglot shaped the TypeScript adaptive design (doc 17), not the Rust engine's presets; it is still development-grade for HarnessKit as a whole.",
            "The tests are hidden until grading, so the solve preset's regression check has no suite to run: its checks are 'a change exists' and 'the changed files parse'. This round measures what front-loaded context and the agent loop around it add on a harder benchmark, and shows the known gap on tasks without tests.",
        ],
    )


def main():
    for e in [triage(), research_hard(), coding_polyglot()]:
        path = os.path.join(EXP, f"{e['id']}.json")
        if os.path.exists(path):
            print(f"kept {os.path.relpath(path)} (already registered)")
            continue
        with open(path, "w") as f:
            json.dump(e, f, indent=2)
            f.write("\n")
        sel = e["benchmark"]["task_selection"]
        print(f"wrote {os.path.relpath(path)}: {sel.get('n') or len(sel.get('ids', [])) or 'all'} tasks, {e['trials']} trial(s)")


if __name__ == "__main__":
    main()

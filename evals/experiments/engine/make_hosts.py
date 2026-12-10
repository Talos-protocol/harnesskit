"""Write the pre-registrations for the Rust harness engine inside Claude Code and Codex (doc 25 §12).

    python3 evals/experiments/engine/make_hosts.py [--codex-model openai:<model>]

Each agent CLI runs in three ways on the same tasks:

    plain        the CLI alone (bare)
    typescript   the CLI with the TypeScript HarnessKit (the host mode every earlier pilot used)
    rust         the CLI with the Rust harness engine (`hk-harness mcp`): the same agent loop,
                 with the engine's front-loaded context, tools, checks and landing

so the Rust engine is compared with the agent alone (the claim) and with what it replaces. For
Claude Code the cheap models (Haiku, Sonnet) run all three, and Opus runs alone as the ceiling:
the question is whether a cheaper model with the engine gets close to the expensive one without it.

Runs on the owner's machine with the CLIs logged in to their own accounts (no API keys).
Writes evals/experiments/engine-host-1-{research,coding}-{claude-code,codex}.json.
"""

import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "hybrid"))
from make_pilot import ANALYSIS, EXP, HAIKU, OPUS, SONNET, seen_ids  # noqa: E402

CLAUDE_ARGS = ["--disallowedTools", "WebSearch", "WebFetch"]
MIX = {"effort": "medium"}


def arm(agent, model, condition="harnessed"):
    return {"agent": agent, "condition": condition, "model": model}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


SECONDARY = [
    {"name": "cost_usd_by_arm", "definition": "Per arm, mean list-price-equivalent USD per trial (Claude Code's total_cost_usd); tokens per trial for Codex, which reports no cost."},
    {"name": "tokens_delta", "definition": "Paired per-task mean total tokens between arms, cached input reported separately."},
    {"name": "wall_s_delta", "definition": "Paired per-task mean wall seconds between arms (grading excluded)."},
    {"name": "engine_use", "definition": "Rust arms, from the engine's journal: whether hk_start was called, harness tool calls vs. the agent's own tools, submissions and their verdicts, and runs whose result was landed by the engine after the agent ended without an accepted submission."},
    {"name": "check_health", "definition": "Rust arms: false-rejection rate per check and kind (evals/gates/replay.py), and resolve rate by support label."},
]


def claude_agents(harness):
    common = {"kind": "cli", "cli": "claude", "extra_args": CLAUDE_ARGS, "mix": MIX}
    if harness:
        common["harness"] = harness
    return [
        {"id": "cc", **common, "conditions": ["bare", "harnessed"], "models": [HAIKU, SONNET]},
        # No bare arm: it would repeat cc's bare arm exactly.
        {"id": "cc-rust", **common, "host_engine": "rust", "conditions": ["harnessed"], "models": [HAIKU, SONNET]},
        {"id": "cc-opus", **common, "conditions": ["bare"], "models": [OPUS]},
    ]


def claude_hypotheses(h):
    return [
        hyp(f"H1-{h}-haiku-rust-vs-plain", "Haiku in Claude Code with the Rust harness engine resolves more tasks than Haiku in Claude Code alone.", arm("cc", HAIKU, "bare"), arm("cc-rust", HAIKU), "resolve_rate", "greater", True),
        hyp(f"H2-{h}-haiku-rust-vs-typescript", "With Haiku, the Rust engine resolves a different share of tasks than the TypeScript HarnessKit.", arm("cc", HAIKU), arm("cc-rust", HAIKU), "resolve_rate", "two-sided"),
        hyp(f"H3-{h}-haiku-rust-vs-opus", "Haiku with the Rust engine resolves a different share of tasks than Opus alone.", arm("cc-opus", OPUS, "bare"), arm("cc-rust", HAIKU), "resolve_rate", "two-sided"),
        hyp(f"H4-{h}-haiku-rust-vs-opus-cost", "Haiku with the Rust engine costs less per task than Opus alone.", arm("cc-opus", OPUS, "bare"), arm("cc-rust", HAIKU), "cost_usd", "less"),
        hyp(f"H5-{h}-sonnet-rust-vs-plain", "Sonnet in Claude Code with the Rust engine resolves more tasks than Sonnet alone.", arm("cc", SONNET, "bare"), arm("cc-rust", SONNET), "resolve_rate", "greater"),
        hyp(f"H6-{h}-sonnet-rust-vs-opus", "Sonnet with the Rust engine resolves a different share of tasks than Opus alone.", arm("cc-opus", OPUS, "bare"), arm("cc-rust", SONNET), "resolve_rate", "two-sided"),
        hyp(f"H7-{h}-haiku-rust-vs-typescript-cost", "With Haiku, the Rust engine costs less per task than the TypeScript HarnessKit.", arm("cc", HAIKU), arm("cc-rust", HAIKU), "cost_usd", "less"),
    ]


def codex_agents(harness, model):
    common = {"kind": "cli", "cli": "codex", "models": [model]}
    if harness:
        common["harness"] = harness
    return [
        {"id": "cx", **common, "conditions": ["bare", "harnessed"]},
        {"id": "cx-rust", **common, "host_engine": "rust", "conditions": ["harnessed"]},
    ]


def codex_hypotheses(h, model):
    return [
        hyp(f"H1-{h}-codex-rust-vs-plain", "Codex with the Rust harness engine resolves more tasks than Codex alone.", arm("cx", model, "bare"), arm("cx-rust", model), "resolve_rate", "greater", True),
        hyp(f"H2-{h}-codex-rust-vs-typescript", "In Codex, the Rust engine resolves a different share of tasks than the TypeScript HarnessKit.", arm("cx", model), arm("cx-rust", model), "resolve_rate", "two-sided"),
        hyp(f"H3-{h}-codex-rust-tokens", "In Codex, the Rust engine uses fewer tokens per task than the TypeScript HarnessKit.", arm("cx", model), arm("cx-rust", model), "tokens", "less"),
    ]


BENCH = {
    "research": ("musique-ans-400", "musique_ans_v1.0_dev@bdsaglam/22873a40/sample400", "dev", "musique-ans", 20, None, False, "exact match (EM = 1) of the collected answer against the gold answer or an alias.", {"max_cost_usd": 40, "max_wall_hours": 8}),
    # ClassEval has a handful of untouched tasks left, so coding draws from all of it (development-grade, see the notes).
    "coding": ("classeval", "ClassEval@fef204b3/stdlib-only", "test", "classeval", 12, {"name": "coding", "input": {}}, True, "the class's hidden ClassEval unittest suite passes on the work tree.", {"max_cost_usd": 60, "max_wall_hours": 10}),
}


def experiment(h, host, codex_model):
    bench, version, split, prefix, n, harness, reuse, resolved, budget = BENCH[h]
    me = f"engine-host-1-{h}-{host}"
    excl = [] if reuse else seen_ids(prefix, skip=me)
    if host == "claude-code":
        agents, hyps, models, cells = claude_agents(harness), claude_hypotheses(h), [HAIKU, SONNET, OPUS], 7
        primary = f"Haiku with the Rust engine (cc-rust) minus Haiku alone (cc bare), per task over {n} tasks, one trial each."
    else:
        agents, hyps, models, cells = codex_agents(harness, codex_model), codex_hypotheses(h, codex_model), [codex_model], 3
        primary = f"Codex with the Rust engine (cx-rust) minus Codex alone (cx bare), per task over {n} tasks, one trial each."
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": f"The Rust harness engine inside {'Claude Code' if host == 'claude-code' else 'Codex'} ({h}): agent alone vs. TypeScript HarnessKit vs. Rust engine",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": split, "task_selection": {"method": "sha256-salted", "salt": me, "n": n, "exclude": excl}},
        "agents": agents,
        "models": models,
        "trials": 1,
        "seeds": [1],
        "hypotheses": hyps,
        "primary_metric": {"name": "resolve_rate_delta", "definition": f"{primary} Resolved = {resolved} A crash or timeout counts as not resolved."},
        "secondary_metrics": SECONDARY,
        "sample_size": {"tasks": n, "trials": 1, "justification": f"Pilot on the owner's accounts: {n} tasks x {cells} cells = {n * cells} trials. It shows whether the agents use the engine, what it costs and whether accuracy moves; at this size only a large effect would be significant (at 12-29% run-to-run noise, doc 19). A powered round needs a freshly plucked suite and several trials."},
        "analysis": {**ANALYSIS, "multiple_comparisons": "One confirmatory hypothesis per experiment (the engine vs. the agent alone, on the cheapest model); the rest are exploratory and reported unadjusted. A pilot: no release decision rests on it."},
        "budget": budget,
        "notes": [
            "Runs on the owner's machine with the CLI logged in to the owner's own account (no API keys). Costs are the CLI's list-price equivalents where it reports them; plan usage limits are the real constraint, and a refused trial is not recorded and is rerun.",
            "The Rust arm starts `hk-harness mcp --harness <preset>` as the CLI's only MCP server (coding → solve, research → answer), with the task file and the trial's run id; nothing of the TypeScript harness is installed in its workspace. The prompt adds one line: call hk_start first, finish with the harness's finish tool.",
            "The agent keeps its own tools in every arm: the Rust engine's checks judge the workspace and the submission, whichever tools made them. If the agent ends without an accepted submission, the engine lands its best result (the last submission, or its fallback) when the session ends.",
            "The model's commands through the engine's shell run in the OS sandbox when it works inside the CLI's own sandbox; otherwise the journal records `sandbox: none`.",
            "Tasks: salted sha256 order over the whole benchmark (ClassEval has too few untouched tasks); read coding as development-grade." if reuse else f"Tasks: salted sha256 order after excluding the {len(excl)} task ids any earlier experiment on this benchmark listed or excluded.",
            "Before running: one smoke trial per arm (`lift run ... --limit 1`) to confirm the CLI starts the MCP server and calls hk_start. The fake-CLI tests (ts/test/lift-rust-host.test.ts) check the wiring, not the real CLIs.",
        ],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--codex-model", default="openai:gpt-5.6-sol", help="the model Codex runs (as registered in earlier Codex experiments)")
    a = ap.parse_args()
    for h in ("research", "coding"):
        for host in ("claude-code", "codex"):
            e = experiment(h, host, a.codex_model)
            path = os.path.join(EXP, f"{e['id']}.json")
            with open(path, "w") as f:
                json.dump(e, f, indent=2)
                f.write("\n")
            print(f"wrote {os.path.relpath(path)}: {e['benchmark']['task_selection']['n']} tasks, {len(e['agents'])} agents")


if __name__ == "__main__":
    main()

"""Write the hybrid-model pilot pre-registrations (Claude Code, mixed Claude models).

    python3 evals/experiments/hybrid/make_pilot.py

Writes evals/experiments/hybrid-pilot-{research,coding}-claude-code.json. Tasks are
picked by the runner (salted sha256 order) from each benchmark after excluding
every task any earlier experiment on that benchmark family has listed, so the
pilot never touches the release-1 holdout or the research holdouts (holdout 2
stays unseen). Re-running this script after results exist changes nothing that
is locked unless the arms below are edited, which the lock refuses.
"""

import glob
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
EXP = os.path.dirname(HERE)

OPUS = "anthropic:claude-opus-5-5"
SONNET = "anthropic:claude-sonnet-5-5"
HAIKU = "anthropic:claude-haiku-5-5"

POLICY = (
    "You can hand work to helper subagents that run on a smaller, cheaper model. Give them bulk reading, "
    "searching and test running, each with a precise brief, and run independent briefs in parallel. Keep the "
    "plan, the reasoning across facts and the final answer or edits to yourself. Check a helper's report "
    "against the files before you rely on it."
)
ADVISOR = " Consult your advisor before you commit to a plan for a multi-step problem, and once before your final answer if you are not sure of it."

READER = {
    "model": HAIKU,
    "description": "Fast reader on a small model. Use it to read or search many files and bring back the passages that matter, with file paths and short verbatim quotes.",
    "prompt": "You read and search files for the agent that called you. Read only what the brief asks for. Reply with the relevant passages as short verbatim quotes, each with its file path, then one line saying what they show. Do not edit files and do not guess beyond the text.",
    "tools": ["Read", "Grep", "Glob"],
}
TESTER = {
    "model": HAIKU,
    "description": "Test runner on a small model. Use it to run a test command and report which tests fail and why, briefly.",
    "prompt": "You run the test command you are given and report the result: how many tests passed and failed, and for each failure the test name, the assertion or exception, and the line it points at. Do not edit files.",
    "tools": ["Bash", "Read", "Grep"],
}


def seen_ids(prefix, skip=None):
    """Every task id an earlier experiment on this benchmark family listed or excluded.

    skip=None reproduces pilot 1's registered list (written before any hybrid-* file but its own
    existed); otherwise only the experiment `skip` itself is left out.
    """
    ids = set()
    for f in glob.glob(os.path.join(EXP, "*.json")):
        name = os.path.basename(f)
        if (skip is None and name.startswith(("hybrid-pilot-", "hybrid-routed-"))) or name == f"{skip}.json":
            continue
        e = json.load(open(f))
        b = e.get("benchmark", {})
        if not str(b.get("id", "")).startswith(prefix):
            continue
        ts = b.get("task_selection", {})
        ids.update(ts.get("ids", []))
        ids.update(ts.get("exclude", []))
        if skip is not None and ts.get("method") == "sha256-salted":
            # Salted selections name no ids: ask the runner which tasks the experiment selects.
            ids.update(planned_tasks(f))
    return sorted(ids)


def planned_tasks(path):
    import subprocess

    root = os.path.dirname(os.path.dirname(EXP))
    out = subprocess.run(["node", os.path.join(root, "ts", "src", "evals", "cli.ts"), "lift", "plan", path, "--json"], cwd=root, capture_output=True, text=True, check=True)
    return json.loads(out.stdout)["tasks"]


def agents(workers, extra, harness=None):
    common = {"kind": "cli", "cli": "claude", "conditions": ["bare", "harnessed"], "extra_args": extra}
    if harness:
        common["harness"] = harness
    return [
        {"id": "cc-solo", **common, "models": [OPUS, SONNET], "mix": {"effort": "medium"}},
        {"id": "cc-workers", **common, "models": [OPUS], "mix": {"effort": "medium", "workers": workers, "policy": POLICY}},
        {"id": "cc-hybrid", **common, "models": [SONNET], "mix": {"effort": "medium", "workers": workers, "advisor": OPUS, "policy": POLICY + ADVISOR}},
    ]


def arm(agent, model, condition="harnessed"):
    return {"agent": agent, "condition": condition, "model": model}


def hypotheses(h):
    return [
        {"id": f"H1-{h}-hybrid-vs-opus", "statement": "Sonnet with Haiku helpers and an Opus advisor, under HarnessKit, resolves a different share of tasks than Opus alone under HarnessKit.", "arms": [arm("cc-solo", OPUS), arm("cc-hybrid", SONNET)], "metric": "resolve_rate", "direction": "two-sided", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": True},
        {"id": f"H2-{h}-hybrid-cost", "statement": "The hybrid arm costs less per task than Opus alone (both under HarnessKit; list-price-equivalent USD from Claude Code).", "arms": [arm("cc-solo", OPUS), arm("cc-hybrid", SONNET)], "metric": "cost_usd", "direction": "less", "test": "paired-bootstrap", "alpha": 0.05, "confirmatory": False},
        {"id": f"H3-{h}-workers-vs-opus", "statement": "Opus with Haiku helpers resolves a different share of tasks than Opus alone (both under HarnessKit).", "arms": [arm("cc-solo", OPUS), arm("cc-workers", OPUS)], "metric": "resolve_rate", "direction": "two-sided", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": False},
        {"id": f"H4-{h}-workers-cost", "statement": "Opus with Haiku helpers costs less per task than Opus alone (both under HarnessKit).", "arms": [arm("cc-solo", OPUS), arm("cc-workers", OPUS)], "metric": "cost_usd", "direction": "less", "test": "paired-bootstrap", "alpha": 0.05, "confirmatory": False},
        {"id": f"H5-{h}-hybrid-vs-sonnet", "statement": "Adding Haiku helpers and an Opus advisor lets Sonnet resolve more tasks than Sonnet alone (both under HarnessKit).", "arms": [arm("cc-solo", SONNET), arm("cc-hybrid", SONNET)], "metric": "resolve_rate", "direction": "greater", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": False},
        {"id": f"H6-{h}-lift-hybrid", "statement": "Under the hybrid mix, HarnessKit resolves more tasks than Claude Code without it.", "agent": "cc-hybrid", "compare": ["bare", "harnessed"], "metric": "resolve_rate", "direction": "greater", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": False},
        {"id": f"H7-{h}-lift-solo", "statement": "With one model (Opus, and Sonnet), HarnessKit resolves more tasks than Claude Code without it.", "agent": "cc-solo", "compare": ["bare", "harnessed"], "metric": "resolve_rate", "direction": "greater", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": False},
    ]


ANALYSIS = {
    "paired_unit": "task",
    "tests": [
        "McNemar's exact test on task-matched pairs of arms (one trial per task): two-sided for the confirmatory hybrid-vs-Opus comparison, one-sided where a hypothesis states a direction.",
        "Paired bootstrap over tasks (B=10000, seed 20261210, percentile 95% CI) of the resolve-rate, cost, token and wall-time deltas between arms.",
    ],
    "bootstrap": {"B": 10000, "seed": 20261210, "level": 0.95},
    "multiple_comparisons": "One confirmatory hypothesis per experiment; the rest are exploratory and reported unadjusted. This is a pilot: it sizes cost and delegation behaviour for a powered round, and no release decision rests on it.",
    "exclusions": "None after registration. A trial Claude Code ends with a usage-limit or rate-limit refusal is not recorded and is rerun later.",
    "missing_data": "A crash, timeout or empty answer counts as not resolved. Cost is list-price-equivalent USD as Claude Code reports it (total_cost_usd and modelUsage); a trial without it is left out of cost comparisons, never estimated.",
    "stopping_rule": "Run every registered cell once, or stop at the budget cap and report INCOMPLETE.",
}

SECONDARY = [
    {"name": "cost_usd_by_model", "definition": "Per arm, mean list-price-equivalent USD per trial for each model Claude Code used (modelUsage), so the share spent on helpers and the advisor is visible."},
    {"name": "delegation", "definition": "Per arm, subagents spawned per trial by type (Claude Code's subagent_stats) and the share of trials with none: a mix whose helpers are never used is a single model in practice."},
    {"name": "wall_s_delta", "definition": "Paired per-task mean wall seconds between arms (grading excluded)."},
    {"name": "tokens_delta", "definition": "Paired per-task mean total tokens between arms (input includes cache reads and writes)."},
]


def experiment(h, bench, version, prefix, n, salt, workers, harness, budget, resolved, note):
    excl = seen_ids(prefix)
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": f"hybrid-pilot-{h}-claude-code",
        "title": f"Hybrid Claude model mixes in Claude Code, with and without HarnessKit ({h}, pilot)",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": "dev", "task_selection": {"method": "sha256-salted", "salt": salt, "n": n, "exclude": excl}},
        "agents": agents(workers, ["--disallowedTools", "WebSearch", "WebFetch"], harness),
        "models": [OPUS, SONNET],
        "trials": 1,
        "seeds": [1],
        "hypotheses": hypotheses(h),
        "primary_metric": {"name": "resolve_rate_delta", "definition": f"Hybrid arm (cc-hybrid, Sonnet main) minus Opus alone (cc-solo, Opus), both harnessed, per task over {n} tasks, one trial each. Resolved = {resolved} A crash or timeout counts as not resolved."},
        "secondary_metrics": SECONDARY,
        "sample_size": {"tasks": n, "trials": 1, "justification": f"Pilot. {n} tasks x 8 cells (cc-solo on Opus and Sonnet, cc-workers on Opus, cc-hybrid on Sonnet; bare and harnessed each) = {8 * n} trials. It detects only very large differences; its job is to measure cost per arm, whether the main model delegates at all, and failure modes, to size a powered round on a freshly plucked release-2 suite."},
        "analysis": ANALYSIS,
        "budget": budget,
        "notes": [
            "Runs on the owner's machine with Claude Code logged in to their own account (no API keys). Costs are Claude Code's list-price equivalents; the plan's usage limits, not dollars, are the real constraint.",
            "Every arm gets the same effort (medium), the same disallowed tools and the same prompt; the mix arms add the helpers (--agents), the advisor (advisorModel setting) and one policy paragraph (--append-system-prompt), identically in bare and harnessed, so bare vs harnessed differs only by HarnessKit.",
            "Claude Code also makes small background calls on Haiku in every arm (titles and the like); they show up in modelUsage and are part of each arm's cost.",
            f"Tasks: salted sha256 order over the benchmark after excluding the {len(excl)} task ids any earlier experiment on it listed, so the release-1 holdout and the research holdouts stay unused.",
            note,
        ],
    }


def main():
    research = experiment(
        "research", "musique-ans-400", "musique_ans_v1.0_dev@bdsaglam/22873a40/sample400", "musique-ans", 10, "hybrid-pilot-1-research",
        {"reader": READER}, None, {"max_cost_usd": 40, "max_wall_hours": 8},
        "exact match (EM = 1) of the collected answer against the gold answer or an alias.",
        "Research host mode offers the pipeline and adaptive strategies only; the evidence strategy (hk-evidence engine) is not exposed over MCP yet, so this pilot measures the default host-mode research harness.",
    )
    coding = experiment(
        "coding", "classeval", "ClassEval@fef204b3/stdlib-only", "classeval", 10, "hybrid-pilot-1-coding",
        {"reader": READER, "tester": TESTER}, {"name": "coding", "input": {}}, {"max_cost_usd": 60, "max_wall_hours": 10},
        "the class's hidden ClassEval unittest suite passes on the work tree.",
        "ClassEval's default host harness is multi; this pilot opens the coding harness (agent harness override), the release-1 coding comparison.",
    )
    for e in (research, coding):
        path = os.path.join(EXP, f"{e['id']}.json")
        with open(path, "w") as f:
            json.dump(e, f, indent=1, ensure_ascii=False)
            f.write("\n")
        print(path, len(e["benchmark"]["task_selection"]["exclude"]), "excluded")


if __name__ == "__main__":
    main()

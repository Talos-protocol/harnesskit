"""Write the Antigravity hybrid pilot pre-registrations (triage and coding).

    python3 evals/experiments/hybrid/make_agy.py

Antigravity CLI (agy, headless) with Gemini 4: Neon is the main (larger) model,
Hydrogen the small one (Antigravity's flash tier ran Hydrogen when probed on
2026-12-10). Three ways to run each task:

  agy-solo    one model for everything: Neon, and Hydrogen; bare and harnessed
  agy-routed  Neon main; HarnessKit hands its worker and reviewer phases to
              .agents/agents/harnesskit-*.md subagents on the flash tier
              (triage: reproduce; coding: the review lenses)

Antigravity reports tokens, not cost, so cost is compared as tokens on the
main model (main_tokens) and total tokens. Tasks are fresh: every task any
earlier experiment on the benchmark listed or selected is excluded.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_pilot import ANALYSIS, EXP, json, seen_ids  # noqa: E402

NEON = "antigravity:gemini-4-neon-medium"
HYDROGEN = "antigravity:gemini-4-hydrogen-medium"
ROUTE = {"worker": "flash", "reviewer": "flash"}


def agents(harness=None):
    common = {"kind": "cli", "cli": "agy"}
    if harness:
        common["harness"] = harness
    return [
        {"id": "agy-solo", **common, "conditions": ["bare", "harnessed"], "models": [NEON, HYDROGEN]},
        {"id": "agy-routed", **common, "conditions": ["harnessed"], "models": [NEON], "mix": {"route": ROUTE}},
    ]


def arm(agent, model, condition="harnessed"):
    return {"agent": agent, "condition": condition, "model": model}


def hyp(id, statement, a, b, metric, direction, confirmatory=False):
    test = "mcnemar-exact" if metric == "resolve_rate" else "paired-bootstrap"
    return {"id": id, "statement": statement, "arms": [a, b], "metric": metric, "direction": direction, "test": test, "alpha": 0.05, "confirmatory": confirmatory}


def hypotheses(h, routed):
    return [
        hyp(f"H1-{h}-routed", f"With Neon as the main model, handing HarnessKit's {routed} to a flash-tier subagent resolves a different share of tasks than running every phase on Neon.", arm("agy-solo", NEON), arm("agy-routed", NEON), "resolve_rate", "two-sided", True),
        hyp(f"H2-{h}-routed-main-tokens", "Routing lowers the tokens spent on the main (Neon) model per task.", arm("agy-solo", NEON), arm("agy-routed", NEON), "main_tokens", "less"),
        hyp(f"H3-{h}-routed-total-tokens", "Routing changes total tokens per task (both models).", arm("agy-solo", NEON), arm("agy-routed", NEON), "tokens", "two-sided"),
        hyp(f"H4-{h}-routed-vs-plain-neon", "Neon with HarnessKit and routing resolves more tasks than Neon in plain Antigravity.", arm("agy-solo", NEON, "bare"), arm("agy-routed", NEON), "resolve_rate", "greater"),
        hyp(f"H5-{h}-routed-vs-small", "Neon with routing resolves more tasks than Hydrogen alone, both under HarnessKit.", arm("agy-solo", HYDROGEN), arm("agy-routed", NEON), "resolve_rate", "greater"),
        {"id": f"H6-{h}-lift-solo", "statement": "With one model (Neon, and Hydrogen), HarnessKit resolves more tasks than plain Antigravity.", "agent": "agy-solo", "compare": ["bare", "harnessed"], "metric": "resolve_rate", "direction": "greater", "test": "mcnemar-exact", "alpha": 0.05, "confirmatory": False},
    ]


SECONDARY = [
    {"name": "tokens_by_model", "definition": "Per arm, mean tokens per trial on each model (main session from the result event, subagents from their transcripts)."},
    {"name": "delegation", "definition": "Per arm, subagents spawned per trial by type; a routed trial with no spawn ran every phase on the main model."},
    {"name": "wall_s_delta", "definition": "Paired per-task mean wall seconds between arms."},
]


def experiment(h, bench, version, prefix, n, salt, harness, resolved, routed, note, hours):
    me = f"hybrid-agy-{h}"
    excl = seen_ids(prefix, skip=me)
    cells = 5
    return {
        "schema": "harnesskit-evals/experiment/0.1",
        "id": me,
        "title": f"Antigravity with Gemini 4: one model vs HarnessKit routing its {routed} to the flash tier ({h}, pilot)",
        "status": "registered; not run",
        "registered_at": "2026-12-10",
        "registered_by": "HarnessKit maintainers",
        "benchmark": {"id": bench, "version": version, "split": "dev", "task_selection": {"method": "sha256-salted", "salt": salt, "n": n, "exclude": excl}},
        "agents": agents(harness),
        "models": [NEON, HYDROGEN],
        "trials": 1,
        "seeds": [1],
        "hypotheses": hypotheses(h, routed),
        "primary_metric": {"name": "resolve_rate_delta", "definition": f"Routed (agy-routed) minus single-model (agy-solo), both harnessed, Neon main, per task over {n} tasks, one trial each. Resolved = {resolved} A crash, timeout or failed agy status counts as not resolved; a quota or rate-limit refusal is not recorded and is rerun."},
        "secondary_metrics": SECONDARY,
        "sample_size": {"tasks": n, "trials": 1, "justification": f"Pilot. {n} tasks x {cells} cells (agy-solo bare and harnessed on Neon and Hydrogen; agy-routed harnessed on Neon) = {cells * n} trials. Sizes a powered round; detects only very large differences."},
        "analysis": {**ANALYSIS, "tests": [ANALYSIS["tests"][0].replace("hybrid-vs-Opus", "routed-vs-Neon"), ANALYSIS["tests"][1].replace("cost, token", "token, main-model token")], "missing_data": ANALYSIS["missing_data"].replace("Cost is list-price-equivalent USD as Claude Code reports it (total_cost_usd and modelUsage); a trial without it is left out of cost comparisons, never estimated.", "Antigravity reports no cost: token comparisons only. A trial without per-model usage is left out of main-token comparisons, never estimated.")},
        "budget": {"max_wall_hours": hours},
        "notes": [
            "Runs on the owner's Mac with the Antigravity CLI (agy 1.5.27) signed in to their Google account (no API keys): agy -p --output-format stream-json --dangerously-skip-permissions in the task workspace. The user's global Antigravity config (~/.gemini) loads in every arm; agy has no flag to switch it off.",
            "Model roles measured 2026-12-10: a flash-tier subagent ran gemini-4-hydrogen; Neon is taken as the larger model (Antigravity names its models by codename).",
            f"Routing: agy-routed's harnessed workspace gets .agents/agents/harnesskit-worker.md and harnesskit-reviewer.md (model: flash), as `harnesskit init` writes them; hk_status tells the host to invoke_subagent them for {routed}. agy-solo gets none.",
            f"Tasks: salted sha256 order after excluding the {len(excl)} task ids any earlier experiment on this benchmark listed or selected.",
            note,
        ],
    }


def main():
    triage = experiment(
        "triage", "swe-bench-lite-loc", None, "swe-bench-lite-loc", 10, "hybrid-agy-1-triage",
        None, "the gold file is among the harness's or the answer's top-ranked files (official localization Acc@5, as in release-1).",
        "reproduce phase", "Triage's reproduce phase became a worker phase on 2026-12-10 (it writes and runs a failing repro script under gates that check it fails and matches the symptom). Smoke run: Neon handed reproduce to Hydrogen; Neon 0.68M tokens, Hydrogen 3.3M; all gates passed; Acc@1.", 8,
    )
    coding = experiment(
        "coding", "classeval", "ClassEval@fef204b3/stdlib-only", "classeval", 10, "hybrid-agy-1-coding",
        {"name": "coding", "input": {}}, "the class's hidden ClassEval unittest suite passes on the work tree.",
        "review lenses", "ClassEval opens the coding harness (agent harness override); only its review lenses (role reviewer) are routed.", 8,
    )
    return triage, coding


if __name__ == "__main__":
    import subprocess

    root = os.path.dirname(os.path.dirname(EXP))
    for e in main():
        if e["benchmark"]["version"] is None:
            # The adapter's version string, from the runner.
            out = subprocess.run(["node", "-e", "const {BENCHMARKS}=await import(process.argv[1]);console.log(BENCHMARKS[process.argv[2]]().version)", os.path.join(root, "ts", "src", "evals", "external", "index.ts"), e["benchmark"]["id"]], cwd=root, capture_output=True, text=True, check=True, input="")
            e["benchmark"]["version"] = out.stdout.strip().splitlines()[-1]
        path = os.path.join(EXP, f"{e['id']}.json")
        with open(path, "w") as f:
            json.dump(e, f, indent=1, ensure_ascii=False)
            f.write("\n")
        print(path, e["benchmark"]["version"], len(e["benchmark"]["task_selection"]["exclude"]), "excluded")

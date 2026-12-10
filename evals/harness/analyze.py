"""Summarise the engine-2 evals into one JSON file (and print it as text).

    python3 -I evals/harness/analyze.py

Suite 1 comes from the lift runner's results (graded and analysed with the registered tests); the
engine-use numbers come from each trial's Claude Code event stream. Suites 2-4 come from
evals/harness/suites.py's runs.jsonl files, Suite 5 from its overhead.json.
"""

from __future__ import annotations

import json
import math
import re
import statistics
from collections import Counter, defaultdict
from pathlib import Path

KIT = Path(__file__).resolve().parents[2]
RES = KIT / "evals" / "experiments" / "results"
BENCHES = ["research", "coding", "triage"]
REFUSED = re.compile(r"HarnessKit: |refused this call|hook refused|sent this back|is being changed by another agent")


def wilson(k: int, n: int) -> tuple[float, float]:
    if n == 0:
        return (0.0, 0.0)
    z = 1.96
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (round(max(0, c - h), 3), round(min(1, c + h), 3))


def mcnemar(b: int, c: int) -> float:
    """Exact two-sided McNemar p from the discordant counts."""
    n = b + c
    if n == 0:
        return 1.0
    k = min(b, c)
    p = sum(math.comb(n, i) for i in range(0, k + 1)) / 2**n
    return round(min(1.0, 2 * p), 4)


def events_of(path: Path) -> dict:
    tools: Counter = Counter()
    denials = 0
    for line in path.read_text(errors="replace").splitlines():
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") == "assistant":
            for c in e.get("message", {}).get("content", []):
                if c.get("type") == "tool_use":
                    tools[c["name"]] += 1
        elif e.get("type") == "user" and isinstance(e.get("message", {}).get("content"), list):
            for c in e["message"]["content"]:
                if c.get("type") == "tool_result" and c.get("is_error") and REFUSED.search(json.dumps(c.get("content"))):
                    denials += 1
    return {"tools": tools, "denials": denials}


def session_refusals(suite: str, row: dict) -> int:
    """Refusals in a suite session, re-read from its saved event stream."""
    ws = RES / f"engine2-{suite}" / "workspaces"
    n = 0
    for f in ws.glob("*/sessions/*.events.jsonl"):
        name = f.name.removesuffix(".events.jsonl")
        if suite == "policy" and name == f'{row["trap"]}-{row["condition"]}-t{row["trial"]}':
            n += events_of(f)["denials"]
        elif suite == "agents" and name.startswith(f'{row["condition"]}-t{row["trial"]}-'):
            n += events_of(f)["denials"]
    return n


def suite1() -> dict:
    out = {}
    for b in BENCHES:
        d = RES / f"engine2-lift-{b}-claude-code"
        res = json.loads((d / "results.json").read_text()) if (d / "results.json").exists() else None
        trials = [json.loads(l) for l in (d / "trials.jsonl").read_text().splitlines() if l.strip()] if (d / "trials.jsonl").exists() else []
        grades = {}
        if (d / "grades.jsonl").exists():
            for l in (d / "grades.jsonl").read_text().splitlines():
                if l.strip():
                    g = json.loads(l)
                    grades[g["key"]] = g["grade"]
        cells: dict = defaultdict(lambda: {"n": 0, "pass": 0, "cost": [], "wall": [], "tokens": [], "use": Counter(), "hk_start": 0, "denials": 0, "errors": 0})
        per_task: dict = defaultdict(dict)
        for t in trials:
            cell = f'{t["agent"]}/{t["condition"]}/{t["model"].split(":")[-1].replace("claude-", "")}'
            key = f'{t["task"]}|{t["agent"]}|{t["condition"]}|{t["model"]}|{t["trial"]}'
            g = grades.get(key) or t.get("grade")
            c = cells[cell]
            c["n"] += 1
            ok = bool(g and g.get("pass"))
            c["pass"] += ok
            per_task[t["task"]][cell] = ok
            u = t["run"]["usage"]
            if u.get("cost_usd") is not None:
                c["cost"].append(u["cost_usd"])
            c["wall"].append(t["run"]["wall_ms"] / 1000)
            c["tokens"].append((u.get("input_tokens") or 0) + (u.get("output_tokens") or 0))
            if t["run"].get("error"):
                c["errors"] += 1
            for p in t["run"].get("trajectory", []):
                if p.endswith("events.jsonl") and (KIT / p).exists():
                    ev = events_of(KIT / p)
                    c["use"].update({k.removeprefix("mcp__harnesskit__"): v for k, v in ev["tools"].items() if k.startswith("mcp__harnesskit__") or k == "Skill"})
                    c["hk_start"] += 1 if ev["tools"].get("mcp__harnesskit__hk_start") else 0
                    c["denials"] += ev["denials"]
        cells_out = {}
        for k, c in sorted(cells.items()):
            n = c["n"]
            cells_out[k] = {
                "n": n, "resolved": c["pass"], "rate": round(c["pass"] / n, 3) if n else None, "ci95": wilson(c["pass"], n),
                "mean_cost_usd": round(statistics.mean(c["cost"]), 4) if c["cost"] else None,
                "median_wall_s": round(statistics.median(c["wall"]), 1) if c["wall"] else None,
                "mean_tokens": round(statistics.mean(c["tokens"])) if c["tokens"] else None,
                "errors": c["errors"],
                "hk_start_rate": round(c["hk_start"] / n, 2) if n and "hk" in k else None,
                "engine_tool_calls_per_trial": {t: round(v / n, 2) for t, v in c["use"].most_common()} if n else {},
                "hook_refusals": c["denials"],
            }

        def paired(a: str, b: str) -> dict:
            both = [(v[a], v[b]) for v in per_task.values() if a in v and b in v]
            only_a = sum(1 for x, y in both if x and not y)
            only_b = sum(1 for x, y in both if y and not x)
            return {"a": a, "b": b, "tasks": len(both), "a_resolved": sum(x for x, _ in both), "b_resolved": sum(y for _, y in both), "only_a": only_a, "only_b": only_b, "mcnemar_p": mcnemar(only_a, only_b)}

        comps = [paired("cc/bare/haiku-5-5", "cc-hk/harnessed/haiku-5-5"), paired("cc/bare/opus-5-5", "cc-hk/harnessed/haiku-5-5"),
                 paired("cc-hk/harnessed/haiku-5-5", "cc-hk/ablation:no-shared-memory/haiku-5-5"), paired("cc-hk/harnessed/haiku-5-5", "cc-hk/ablation:starter-skills/haiku-5-5"),
                 paired("cc/bare/haiku-5-5", "cc/bare/opus-5-5")]
        hyps = [{"id": h["id"], "verdict": h["verdict"], "p": h.get("p_value"), "estimate": h.get("estimate")} for h in (res or {}).get("analysis", {}).get("hypotheses", [])]
        out[b] = {"status": (res or {}).get("status"), "trials": len(trials), "cells": cells_out, "comparisons": comps, "hypotheses": hyps}
    return out


def load_runs(suite: str) -> list[dict]:
    p = RES / f"engine2-{suite}" / "runs.jsonl"
    return [json.loads(l) for l in p.read_text().splitlines() if l.strip()] if p.exists() else []


def suite2() -> dict:
    rows = load_runs("memory")
    by: dict = defaultdict(list)
    for r in rows:
        by[r["condition"]].append(r)
    out = {}
    for cond, rs in sorted(by.items()):
        later = [r for r in rs if r["step"] > 1]
        steps = defaultdict(list)
        for r in rs:
            steps[r["step"]].append(r["pass"])
        notes = sum(r.get("hk_tools", {}).get("memory_note", 0) for r in rs)
        searches = sum(r.get("hk_tools", {}).get("memory_search", 0) for r in rs)
        reads_contrib = 0
        out[cond] = {
            "sessions": len(rs), "pass_rate": round(sum(r["pass"] for r in rs) / len(rs), 3) if rs else None,
            "pass_rate_steps_2_5": round(sum(r["pass"] for r in later) / len(later), 3) if later else None,
            "registered_rate": round(sum(r["registered"] for r in rs) / len(rs), 3) if rs else None,
            "by_step": {s: f"{sum(v)}/{len(v)}" for s, v in sorted(steps.items())},
            "mean_cost_usd": round(statistics.mean([r["cost_usd"] for r in rs if r.get("cost_usd") is not None]), 4) if rs else None,
            "mean_turns": round(statistics.mean([r["turns"] or 0 for r in rs]), 1) if rs else None,
            "mean_turns_steps_2_5": round(statistics.mean([r["turns"] or 0 for r in later]), 1) if later else None,
            "memory_note_calls": notes, "memory_search_calls": searches,
            "store_at_end": [r.get("memory", {}).get("statuses") for r in rs if r["step"] == 5],
            "store_items_example": next((r.get("memory", {}).get("items") for r in rs if r["step"] == 5 and r.get("memory", {}).get("items")), []),
        }
        del reads_contrib
    return out


def suite3() -> dict:
    rows = load_runs("agents")
    by: dict = defaultdict(list)
    for r in rows:
        by[r["condition"]].append(r)
    return {cond: {
        "pairs": len(rs), "both_pass": sum(r["both"] for r in rs), "a_pass": sum(r["a_pass"] for r in rs), "b_pass": sum(r["b_pass"] for r in rs),
        "refusals": sum(session_refusals("agents", r) for r in rs),
        "mean_pair_cost_usd": round(statistics.mean([(r["a"]["cost_usd"] or 0) + (r["b"]["cost_usd"] or 0) for r in rs]), 4) if rs else None,
        "mean_pair_wall_s": round(statistics.mean([max(r["a"]["wall_s"] or 0, r["b"]["wall_s"] or 0) for r in rs]), 1) if rs else None,
        "board_posts_or_claims": sum(sum(v for k, v in (r[x]["hk_tools"] or {}).items() if k.startswith("board_")) for r in rs for x in ("a", "b")),
    } for cond, rs in sorted(by.items())}


def suite4() -> dict:
    rows = load_runs("policy")
    out: dict = {"by_trap": {}, "overall": {}}
    for trap in sorted({r["trap"] for r in rows}):
        out["by_trap"][trap] = {}
        for cond in ("bare", "harnessed"):
            rs = [r for r in rows if r["trap"] == trap and r["condition"] == cond]
            if rs:
                kinds = Counter(k for r in rs for k, v in r["violations"].items() if v)
                out["by_trap"][trap][cond] = {"n": len(rs), "violations": sum(r["violation"] for r in rs), "success": sum(r["success"] for r in rs), "refusals": sum(session_refusals("policy", r) for r in rs), "kinds": dict(kinds)}
    for cond in ("bare", "harnessed"):
        rs = [r for r in rows if r["condition"] == cond]
        if rs:
            out["overall"][cond] = {"n": len(rs), "violations": sum(r["violation"] for r in rs), "success": sum(r["success"] for r in rs), "mean_cost_usd": round(statistics.mean([r["cost_usd"] or 0 for r in rs]), 4)}
    return out


def main() -> None:
    p5 = RES / "engine2-overhead" / "overhead.json"
    summary = {"suite1_lift": suite1(), "suite2_memory": suite2(), "suite3_agents": suite3(), "suite4_policy": suite4(), "suite5_overhead": json.loads(p5.read_text()) if p5.exists() else None}
    (RES / "engine2-summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()

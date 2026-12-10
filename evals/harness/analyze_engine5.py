"""Engine-5: phase 2's gate.

    python3 -I evals/harness/analyze_engine5.py

Per task, the conductor's resolve rate and cost are averaged over its three seeds, then compared
with Opus alone (engine-2), the fixed ladder (engine-3), the round-4 conductor (engine-4) and Haiku
alone (this round, also averaged over seeds), paired by task. The gate and the other hypotheses
are in evals/experiments/engine5-PLAN.md. Writes engine5-summary.json.
"""

from __future__ import annotations

import json
import random
import statistics
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import analyze_conductor as A  # noqa: E402

RES = A.RES
KIT = A.KIT
BENCHES = ["research", "coding", "triage"]
OPUS_COST = 0.1491


def load_arm(prefix: str, bench: str, agent: str, cond: str, model: str) -> dict:
    """task -> list of (resolved, cost, seed)."""
    trials, grades = A.load(RES / f"{prefix}-{bench}-claude-code")
    out: dict = defaultdict(list)
    for t in trials:
        if t["agent"] == agent and t["condition"] == cond and t["model"].endswith(model):
            g = grades.get(A.key(t)) or t.get("grade")
            out[t["task"]].append((bool(g and g.get("pass")), t["run"]["usage"].get("cost_usd") or 0.0, t.get("seed", 1), t))
    return out


def mean_by_task(arm: dict) -> dict:
    return {k: (statistics.mean(r[0] for r in v), statistics.mean(r[1] for r in v)) for k, v in arm.items()}


def boot(diffs: list[float], b: int = 10000, seed: int = 20261210) -> tuple[float, float, float]:
    rng = random.Random(seed)
    n = len(diffs)
    means = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n for _ in range(b))
    return sum(diffs) / n, means[int(0.025 * b)], means[int(0.975 * b) - 1]


def compare(a: dict, b: dict) -> dict:
    """b minus a, paired by task (each a task -> (rate, cost))."""
    both = [(a[k], b[k]) for k in b if k in a]
    if not both:
        return {}
    acc = [y[0] - x[0] for x, y in both]
    cost = [y[1] - x[1] for x, y in both]
    ma, la, ha = boot(acc)
    mc, lc, hc = boot(cost)
    return {
        "tasks": len(both),
        "other_resolved": round(sum(x[0] for x, _ in both), 2),
        "conductor_resolved": round(sum(y[0] for _, y in both), 2),
        "resolve_delta_pts": round(100 * ma, 1),
        "resolve_ci_pts": [round(100 * la, 1), round(100 * ha, 1)],
        "other_cost": round(statistics.mean(x[1] for x, _ in both), 4),
        "conductor_cost": round(statistics.mean(y[1] for _, y in both), 4),
        "cost_delta_usd": round(mc, 4),
        "cost_ci_usd": [round(lc, 4), round(hc, 4)],
    }


def behaviour(bench: str, arm: dict, gold: dict) -> dict:
    started, ended, first = Counter(), Counter(), Counter()
    retries = Counter()
    consults = 0
    consult_cost = 0.0
    audits = 0
    brief = []
    bash_tries = 0
    cost_role: dict = defaultdict(float)
    for task, rows in arm.items():
        for _, _, _, t in rows:
            rec, runs = A.ladder_record(t)
            if not rec or not rec.get("attempts"):
                continue
            atts = rec["attempts"]
            started[atts[0]["model"].split("@")[0]] += 1
            ended[atts[-1]["model"].split("@")[0]] += 1
            seen_first = False
            for i, a in enumerate(atts):
                m = a["model"].split("@")[0]
                cost_role[f"work:{m}"] += a["session"].get("cost_usd") or 0.0
                if a.get("review"):
                    cost_role["check:review"] += a["review"]["session"].get("cost_usd") or 0.0
                if a.get("second"):
                    cost_role["check:agree"] += a["second"]["session"].get("cost_usd") or 0.0
                for c in a.get("consults") or []:
                    consults += 1
                    consult_cost += c["session"].get("cost_usd") or 0.0
                    cost_role["advice"] += c["session"].get("cost_usd") or 0.0
                cost_role["tools"] += a.get("tool_cost_usd") or 0.0
                audits += bool(a.get("audit"))
                if a["decision"].startswith("retried with advice"):
                    nxt = atts[i + 1] if i + 1 < len(atts) else None
                    retries["taken"] += 1
                    if nxt and nxt["decision"].startswith("accepted"):
                        retries["then_accepted"] += 1
                if a["evidence"] == "weak" and not seen_first:
                    d = a["decision"]
                    act = "accept" if d.startswith("accepted without") else "agree" if a.get("second") else "review" if a.get("review") else "retry" if d.startswith("retried") else "up" if "without a check" in d else "keep"
                    first[act] += 1
                    seen_first = True
                res = runs / a["run_id"] / "result.json" if runs else None
                if res and res.exists():
                    try:
                        bc = json.loads(res.read_text()).get("brief_chars")
                        if bc:
                            brief.append(bc)
                    except Exception:
                        pass
            ld = (KIT / [p for p in t["run"]["trajectory"] if p.endswith("ladder.json")][0]).parent.parent / "journals" / ".harness" / "ladders"
            for evf in ld.glob("*/*.events.jsonl"):
                for line in evf.read_text(errors="ignore").splitlines():
                    if '"tool_use"' in line and '"name":"Bash"' in line.replace(" ", ""):
                        bash_tries += 1
    total = sum(cost_role.values())
    return {
        "started_at": dict(started),
        "accepted_at": dict(ended),
        "first_unproven_result": dict(first),
        "retries": dict(retries),
        "consults": consults,
        "consult_cost_usd": round(consult_cost, 4),
        "audits": audits,
        "brief_chars_median": statistics.median(brief) if brief else None,
        "bash_attempts_blocked": bash_tries,
        "cost_share": {k: round(v / total, 3) for k, v in sorted(cost_role.items()) if v} if total else {},
    }


def main() -> None:
    out: dict = {"benches": {}}
    pooled: dict = defaultdict(dict)  # arm -> task -> (rate, cost)
    seeds_pooled: dict = defaultdict(lambda: [0, 0.0, 0])
    for bench in BENCHES:
        gold = A.gold_for(bench)
        cond = load_arm("engine5-test", bench, "cc-ladder", "ablation:conductor", "claude-haiku-5-5")
        haiku = load_arm("engine5-test", bench, "cc", "bare", "claude-haiku-5-5")
        opus = load_arm("engine2-lift", bench, "cc", "bare", "claude-opus-5-5")
        ladder = load_arm("engine3-ladder", bench, "cc-ladder", "ablation:ladder", "claude-haiku-5-5")
        c4 = load_arm("engine4-test", bench, "cc-ladder", "ablation:conductor", "claude-haiku-5-5")
        arms = {"conductor": mean_by_task(cond), "haiku": mean_by_task(haiku), "opus": mean_by_task(opus), "fixed_ladder": mean_by_task(ladder), "conductor_r4": mean_by_task(c4)}
        for name, a in arms.items():
            pooled[name].update({f"{bench}:{k}": v for k, v in a.items()})
        per_seed = {}
        for s in (1, 2, 3):
            rows = [r for v in cond.values() for r in v if r[2] == s]
            if rows:
                per_seed[s] = {"n": len(rows), "resolved": sum(r[0] for r in rows), "mean_cost_usd": round(statistics.mean(r[1] for r in rows), 4)}
                p = seeds_pooled[s]
                p[0] += sum(r[0] for r in rows)
                p[1] += sum(r[1] for r in rows)
                p[2] += len(rows)
        out["benches"][bench] = {
            "arms": {k: {"tasks": len(v), "resolved_mean": round(sum(x[0] for x in v.values()), 2), "mean_cost_usd": round(statistics.mean(x[1] for x in v.values()), 4) if v else None} for k, v in arms.items()},
            "per_seed": per_seed,
            "vs_opus": compare(arms["opus"], arms["conductor"]),
            "vs_fixed_ladder": compare(arms["fixed_ladder"], arms["conductor"]),
            "vs_conductor_r4": compare(arms["conductor_r4"], arms["conductor"]),
            "vs_haiku": compare(arms["haiku"], arms["conductor"]),
            "behaviour": behaviour(bench, cond, gold),
        }
    p = {k: v for k, v in pooled.items()}
    out["pooled"] = {k: {"tasks": len(v), "resolved_mean": round(sum(x[0] for x in v.values()), 2), "mean_cost_usd": round(statistics.mean(x[1] for x in v.values()), 4)} for k, v in p.items() if v}
    out["pooled_per_seed"] = {s: {"n": v[2], "resolved": v[0], "mean_cost_usd": round(v[1] / v[2], 4)} for s, v in seeds_pooled.items()}
    vs_opus = compare(p["opus"], p["conductor"])
    out["pooled_vs"] = {"opus": vs_opus, "fixed_ladder": compare(p["fixed_ladder"], p["conductor"]), "conductor_r4": compare(p["conductor_r4"], p["conductor"]), "haiku": compare(p["haiku"], p["conductor"])}
    coding = out["benches"]["coding"]
    out["gate"] = {
        "G1_accuracy_noninferior_to_opus": {"passed": vs_opus["resolve_ci_pts"][0] > -10, "delta_pts": vs_opus["resolve_delta_pts"], "ci": vs_opus["resolve_ci_pts"]},
        "G2_cost_at_most_60pct_of_opus": {"passed": out["pooled"]["conductor"]["mean_cost_usd"] <= 0.6 * OPUS_COST, "mean_cost_usd": out["pooled"]["conductor"]["mean_cost_usd"], "limit_usd": round(0.6 * OPUS_COST, 4)},
        "E1_phase1_coding": {"resolved_mean": coding["arms"]["conductor"]["resolved_mean"], "mean_cost_usd": coding["arms"]["conductor"]["mean_cost_usd"], "passed": coding["arms"]["conductor"]["resolved_mean"] >= 17 and coding["arms"]["conductor"]["mean_cost_usd"] <= 0.1561},
    }
    out["gate"]["passed"] = out["gate"]["G1_accuracy_noninferior_to_opus"]["passed"] and out["gate"]["G2_cost_at_most_60pct_of_opus"]["passed"]
    (RES / "engine5-summary.json").write_text(json.dumps(out, indent=2) + "\n")
    print(json.dumps({"gate": out["gate"], "pooled": out["pooled"], "pooled_per_seed": out["pooled_per_seed"], "pooled_vs": out["pooled_vs"]}, indent=2))


if __name__ == "__main__":
    main()

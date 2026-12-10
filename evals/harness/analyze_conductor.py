"""Engine-4: the conductor against the fixed ladder and single models, on the same 74 tasks.

    python3 -I evals/harness/analyze_conductor.py

Hypotheses from evals/experiments/engine4-PLAN.md (written before the first trial), paired by task:
H1 the conductor costs less than engine-3's fixed ladder (pooled, paired bootstrap, one-sided);
H2 it is non-inferior in tasks resolved, margin 10 points (pooled, bootstrap 95% lower bound);
H3-H5 exploratory. Also: what the conductor did (where it started, which check it chose, audits,
lessons), how good each check's calls were (research and triage, graded per attempt), the
warm-up's learning curve, and the record it learned. Writes engine4-summary.json.
"""

from __future__ import annotations

import json
import math
import random
import re
import statistics
import string
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

KIT = Path(__file__).resolve().parents[2]
RES = KIT / "evals" / "experiments" / "results"
DATA = KIT / "evals" / "external" / "data"
BENCHES = ["research", "coding", "triage"]
PRESET = {"research": "answer", "coding": "solve", "triage": "locate"}
# arm -> (results dir prefix, agent, condition, model suffix)
ARMS = {
    "haiku": ("engine4-test", "cc", "bare", "claude-haiku-5-5"),
    "conductor": ("engine4-test", "cc-ladder", "ablation:conductor", "claude-haiku-5-5"),
    "cold": ("engine4-test", "cc-ladder", "ablation:conductor-cold", "claude-haiku-5-5"),
    "ladder": ("engine3-ladder", "cc-ladder", "ablation:ladder", "claude-haiku-5-5"),
    "haiku_r3": ("engine3-ladder", "cc", "bare", "claude-haiku-5-5"),
    "sonnet": ("engine3-ladder", "cc", "bare", "claude-sonnet-5-5"),
    "opus": ("engine2-lift", "cc", "bare", "claude-opus-5-5"),
}


def load(d: Path) -> tuple[list[dict], dict]:
    if not (d / "trials.jsonl").exists():
        return [], {}
    trials = [json.loads(l) for l in (d / "trials.jsonl").read_text().splitlines() if l.strip()]
    grades = {}
    if (d / "grades.jsonl").exists():
        for l in (d / "grades.jsonl").read_text().splitlines():
            if l.strip():
                g = json.loads(l)
                grades[g["key"]] = g["grade"]
    return trials, grades


def key(t: dict) -> str:
    return f'{t["task"]}|{t["agent"]}|{t["condition"]}|{t["model"]}|{t["trial"]}'


def norm(s: str) -> str:
    s = s.lower()
    s = "".join(" " if (c in string.punctuation or not c.isprintable()) else c for c in s)
    s = re.sub(r"\b(a|an|the)\b", " ", s)
    return " ".join(s.split())


def gold_for(bench: str) -> dict:
    gold: dict = {}
    if bench == "research":
        for l in (DATA / "musique-ans" / "tasks.jsonl").read_text().splitlines():
            r = json.loads(l)
            gold[r["id"]] = {norm(x) for x in [r["answer"], *r.get("answer_aliases", [])]}
    elif bench == "triage":
        for l in (DATA / "swe-bench-lite-loc" / "tasks.jsonl").read_text().splitlines():
            r = json.loads(l)
            gold[r["instance_id"]] = set(r["gold_files"])
    return gold


def attempt_ok(bench: str, task: str, result: Path, gold: dict):
    if bench not in ("research", "triage") or not result.exists():
        return None
    sub = json.loads(result.read_text()).get("submission") or {}
    if not isinstance(sub, dict):
        return False
    if bench == "research":
        a = sub.get("answer")
        return isinstance(a, str) and norm(re.sub(r"\[P\d+(,\s*P\d+)*\]", "", a).strip().rstrip(".")) in gold[task]
    f = sub.get("files")
    return bool(f) and f[0] in gold[task]


def mcnemar(b: int, c: int) -> float:
    n = b + c
    if n == 0:
        return 1.0
    return round(min(1.0, 2 * sum(math.comb(n, i) for i in range(0, min(b, c) + 1)) / 2**n), 4)


def boot(diffs: list[float], b: int = 10000, seed: int = 20261210) -> tuple[float, float, float, float]:
    """Mean, 95% percentile interval, and the share of resamples at or above zero."""
    rng = random.Random(seed)
    n = len(diffs)
    means = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n for _ in range(b))
    return (sum(diffs) / n, means[int(0.025 * b)], means[int(0.975 * b) - 1], sum(1 for m in means if m >= 0) / b)


def per_task(bench: str) -> tuple[dict, dict]:
    """task -> arm -> (resolved, cost, wall_s); and the conductor arms' trials."""
    per: dict = defaultdict(dict)
    trials_by_arm: dict = defaultdict(dict)
    for arm, (prefix, agent, cond, model) in ARMS.items():
        trials, grades = load(RES / f"{prefix}-{bench}-claude-code")
        for t in trials:
            if t["agent"] == agent and t["condition"] == cond and t["model"].endswith(model):
                g = grades.get(key(t)) or t.get("grade")
                per[t["task"]][arm] = (bool(g and g.get("pass")), t["run"]["usage"].get("cost_usd") or 0.0, t["run"]["wall_ms"] / 1000)
                trials_by_arm[arm][t["task"]] = t
    return per, trials_by_arm


def ladder_record(t: dict):
    for p in t["run"].get("trajectory", []):
        if p.endswith("ladder.json") and (KIT / p).exists():
            try:
                return json.loads((KIT / p).read_text()), (KIT / p).parent.parent / "journals" / ".harness" / "runs"
            except Exception:
                return None, None
    return None, None


def behaviour(bench: str, trials: dict, gold: dict) -> dict:
    """What the conductor did, and how good its checks were."""
    started = Counter()
    ended = Counter()
    first_action = Counter()
    audits = 0
    lessons_given = 0
    lessons_saved = 0
    cost_role = defaultdict(float)
    checks: dict = defaultdict(Counter)  # check -> (verdict, correct) counts
    n = 0
    for task, t in trials.items():
        rec, runs = ladder_record(t)
        if not rec:
            continue
        n += 1
        atts = rec.get("attempts", [])
        if not atts:
            continue
        started[atts[0]["model"].split("@")[0]] += 1
        ended[atts[-1]["model"].split("@")[0]] += 1
        lessons_given += bool(rec.get("lessons_given"))
        lessons_saved += len(rec.get("lessons_saved") or [])
        first = True
        for a in atts:
            m = a["model"].split("@")[0]
            cost_role[f"work:{m}"] += a["session"].get("cost_usd") or 0.0
            if a.get("review"):
                cost_role["check:review"] += a["review"]["session"].get("cost_usd") or 0.0
            if a.get("second"):
                cost_role["check:agree"] += a["second"]["session"].get("cost_usd") or 0.0
            audits += bool(a.get("audit"))
            if a["evidence"] == "weak" and first and not a["decision"].startswith("accepted (it audited"):
                d = a["decision"]
                act = "accept" if d.startswith("accepted without") else "agree" if a.get("second") else "review" if a.get("review") else "escalate" if d.startswith("escalated: sent up without") else "keep"
                first_action[act] += 1
                first = False
            ok = attempt_ok(bench, task, runs / a["run_id"] / "result.json", gold) if runs else None
            if ok is None:
                continue
            if a.get("review"):
                checks["review"][(a["review"]["approved"], ok)] += 1
            if a.get("second"):
                checks["agree"][(a["second"]["agreed"], ok)] += 1
    total = sum(cost_role.values())
    return {
        "trials": n,
        "started_at": dict(started),
        "accepted_at": dict(ended),
        "first_unproven_result": dict(first_action),
        "audits": audits,
        "trials_given_lessons": lessons_given,
        "lessons_saved": lessons_saved,
        "cost_share": {k: round(v / total, 3) for k, v in sorted(cost_role.items())} if total else {},
        "checks": {
            c: {"passed_right": v[(True, True)], "passed_wrong": v[(True, False)], "failed_right": v[(False, True)], "failed_wrong": v[(False, False)]}
            for c, v in checks.items()
        },
    }


def warmup(bench: str) -> dict:
    trials, grades = load(RES / f"shards-engine4-warmup-{bench}" / f"engine4-warmup-{bench}-claude-code")
    rows = sorted((t for t in trials if t["condition"] == "ablation:conductor-warmup"), key=lambda t: t["started_at"])
    base = {t["task"]: t for t in trials if t["condition"] == "bare"}
    out = []
    for i, t in enumerate(rows):
        g = grades.get(key(t)) or {}
        b = base.get(t["task"])
        gb = (grades.get(key(b)) or {}) if b else {}
        out.append({"i": i + 1, "task": t["task"], "resolved": bool(g.get("pass")), "cost": t["run"]["usage"].get("cost_usd") or 0.0, "haiku_resolved": bool(gb.get("pass")) if b else None})
    half = len(out) // 2
    def summ(xs):
        return {"n": len(xs), "resolved": sum(x["resolved"] for x in xs), "mean_cost_usd": round(statistics.mean(x["cost"] for x in xs), 4) if xs else None}
    return {"trials": out, "first_half": summ(out[:half]), "second_half": summ(out[half:])}


def learned(bench: str) -> list:
    """`harnesskit models --json` on the benchmark's store, as a person would see it."""
    store = RES / "experience" / "engine4" / PRESET[bench]
    if not store.exists():
        return []
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / "harnesskit.toml").write_text(
            f'[memory]\npath = {json.dumps(str(store))}\n[models]\nladder = ["claude-haiku-5-5@medium", "claude-sonnet-5-5@medium", "claude-opus-5-5@medium"]\nverifier = "claude-sonnet-5-5@medium"\n'
        )
        bin_ = KIT / "rust" / "target" / "release" / "harnesskit"
        r = subprocess.run([str(bin_), "models", "--json"], cwd=d, capture_output=True, text=True)
        try:
            return json.loads(r.stdout)
        except Exception:
            return []


def summary() -> dict:
    out: dict = {}
    pooled_rows: dict = defaultdict(list)  # arm pair -> per task diffs
    pooled_arms: dict = defaultdict(lambda: {"n": 0, "resolved": 0, "cost": 0.0})
    for bench in BENCHES:
        per, trials = per_task(bench)
        gold = gold_for(bench)
        arms = {}
        for arm in ARMS:
            rows = [v[arm] for v in per.values() if arm in v]
            if rows:
                arms[arm] = {"n": len(rows), "resolved": sum(r[0] for r in rows), "rate": round(sum(r[0] for r in rows) / len(rows), 3), "mean_cost_usd": round(statistics.mean(r[1] for r in rows), 4), "median_wall_s": round(statistics.median(r[2] for r in rows), 1)}
                p = pooled_arms[arm]
                p["n"] += len(rows)
                p["resolved"] += sum(r[0] for r in rows)
                p["cost"] += sum(r[1] for r in rows)
        comps = []
        for a in ("ladder", "cold", "opus", "haiku", "sonnet"):
            both = [(v[a], v["conductor"]) for v in per.values() if a in v and "conductor" in v]
            if not both:
                continue
            oa = sum(1 for x, y in both if x[0] and not y[0])
            ob = sum(1 for x, y in both if y[0] and not x[0])
            comps.append({"against": a, "tasks": len(both), "other_resolved": sum(x[0] for x, _ in both), "conductor_resolved": sum(y[0] for _, y in both), "only_other": oa, "only_conductor": ob, "mcnemar_p": mcnemar(oa, ob), "cost_other": round(statistics.mean(x[1] for x, _ in both), 4), "cost_conductor": round(statistics.mean(y[1] for _, y in both), 4)})
            pooled_rows[a].extend(both)
        out[bench] = {"arms": arms, "comparisons": comps, "conductor": behaviour(bench, trials.get("conductor", {}), gold), "cold": behaviour(bench, trials.get("cold", {}), gold), "warmup": warmup(bench), "learned": learned(bench)}
    pooled = {arm: {"n": p["n"], "resolved": p["resolved"], "rate": round(p["resolved"] / p["n"], 3), "mean_cost_usd": round(p["cost"] / p["n"], 4)} for arm, p in pooled_arms.items() if p["n"]}
    tests = {}
    for a, both in pooled_rows.items():
        acc = [(1.0 if y[0] else 0.0) - (1.0 if x[0] else 0.0) for x, y in both]
        cost = [y[1] - x[1] for x, y in both]
        ma, la, ha, _ = boot(acc)
        mc, lc, hc, share_ge0 = boot(cost)
        oa = sum(1 for x, y in both if x[0] and not y[0])
        ob = sum(1 for x, y in both if y[0] and not x[0])
        tests[a] = {"tasks": len(both), "resolve_delta_pts": round(100 * ma, 1), "resolve_ci_pts": [round(100 * la, 1), round(100 * ha, 1)], "mcnemar_p": mcnemar(oa, ob), "only_other": oa, "only_conductor": ob, "cost_delta_usd": round(mc, 4), "cost_ci_usd": [round(lc, 4), round(hc, 4)], "p_cost_not_lower": round(share_ge0, 4)}
    h = {}
    if "ladder" in tests:
        t = tests["ladder"]
        h["H1_cost_below_fixed_ladder"] = {"supported": t["cost_ci_usd"][1] < 0, "delta_usd": t["cost_delta_usd"], "ci": t["cost_ci_usd"], "p_one_sided": t["p_cost_not_lower"]}
        h["H2_noninferior_10pts"] = {"supported": t["resolve_ci_pts"][0] > -10, "delta_pts": t["resolve_delta_pts"], "ci": t["resolve_ci_pts"]}
    return {"benches": out, "pooled": pooled, "pooled_tests": tests, "hypotheses": h}


if __name__ == "__main__":
    s = summary()
    (RES / "engine4-summary.json").write_text(json.dumps(s, indent=2) + "\n")
    print(json.dumps({"pooled": s["pooled"], "pooled_tests": s["pooled_tests"], "hypotheses": s["hypotheses"]}, indent=2))

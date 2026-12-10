"""The model-ladder round (engine-3), with engine-2's arms on the same tasks.

    python3 -I evals/harness/analyze_ladder.py

Per benchmark: resolve rate and cost per arm (Haiku alone, Sonnet alone, the ladder with and
without its reviewer; Opus alone and Haiku in a HarnessKit project from engine-2); where each
ladder trial was accepted and what it cost by model; how good the reviewer's calls were (each
reviewed attempt's own answer is graded: research by exact match, triage by Acc@1); and the
oracle ladder, the bound a perfect judge of when to move up would reach with the same models.
Writes evals/experiments/results/engine3-summary.json.
"""

from __future__ import annotations

import glob
import json
import math
import re
import statistics
import string
from collections import Counter, defaultdict
from pathlib import Path

KIT = Path(__file__).resolve().parents[2]
RES = KIT / "evals" / "experiments" / "results"
DATA = KIT / "evals" / "external" / "data"
BENCHES = ["research", "coding", "triage"]
ARMS = {
    "haiku": ("engine3", "cc", "bare", "claude-haiku-5-5"),
    "sonnet": ("engine3", "cc", "bare", "claude-sonnet-5-5"),
    "ladder": ("engine3", "cc-ladder", "ablation:ladder", "claude-haiku-5-5"),
    "ladder_no_review": ("engine3", "cc-ladder", "ablation:ladder-no-review", "claude-haiku-5-5"),
    "opus": ("engine2", "cc", "bare", "claude-opus-5-5"),
    "haiku_harness": ("engine2", "cc-hk", "harnessed", "claude-haiku-5-5"),
}


def load(exp_dir: Path) -> tuple[list[dict], dict]:
    trials = [json.loads(l) for l in (exp_dir / "trials.jsonl").read_text().splitlines() if l.strip()] if (exp_dir / "trials.jsonl").exists() else []
    grades = {}
    if (exp_dir / "grades.jsonl").exists():
        for l in (exp_dir / "grades.jsonl").read_text().splitlines():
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


def mcnemar(b: int, c: int) -> float:
    n = b + c
    if n == 0:
        return 1.0
    return round(min(1.0, 2 * sum(math.comb(n, i) for i in range(0, min(b, c) + 1)) / 2**n), 4)


def attempt_correct(bench: str, task: str, result_path: Path, gold: dict) -> bool | None:
    """Grade one ladder attempt from its own result (research and triage only)."""
    if not result_path.exists():
        return None
    r = json.loads(result_path.read_text())
    sub = r.get("submission") or {}
    if bench == "research":
        ans = sub.get("answer") if isinstance(sub, dict) else None
        if not isinstance(ans, str):
            return False
        ans = re.sub(r"\[P\d+(,\s*P\d+)*\]", "", ans).strip().rstrip(".")
        return norm(ans) in {norm(g) for g in gold[task]}
    if bench == "triage":
        files = sub.get("files") if isinstance(sub, dict) else None
        return bool(files) and files[0] in gold[task]
    return None


def bench_summary(bench: str) -> dict:
    data = {}
    for e in ("engine2-lift", "engine3-ladder"):
        data[e.split("-")[0]] = load(RES / f"{e}-{bench}-claude-code")
    gold: dict = {}
    if bench == "research":
        for l in (DATA / "musique-ans" / "tasks.jsonl").read_text().splitlines():
            r = json.loads(l)
            gold[r["id"]] = [r["answer"], *r.get("answer_aliases", [])]
    elif bench == "triage":
        for l in (DATA / "swe-bench-lite-loc" / "tasks.jsonl").read_text().splitlines():
            r = json.loads(l)
            gold[r["instance_id"]] = set(r["gold_files"])
    per: dict = defaultdict(dict)  # task -> arm -> (pass, cost)
    ladder_trials: dict = {}
    for arm, (exp, agent, cond, model) in ARMS.items():
        trials, grades = data[exp]
        for t in trials:
            if t["agent"] == agent and t["condition"] == cond and t["model"].endswith(model):
                g = grades.get(key(t)) or t.get("grade")
                per[t["task"]][arm] = (bool(g and g.get("pass")), t["run"]["usage"].get("cost_usd") or 0.0, t["run"]["wall_ms"] / 1000)
                if arm.startswith("ladder"):
                    ladder_trials[(arm, t["task"])] = t
    arms_out = {}
    for arm in ARMS:
        rows = [v[arm] for v in per.values() if arm in v]
        if rows:
            arms_out[arm] = {"n": len(rows), "resolved": sum(r[0] for r in rows), "rate": round(sum(r[0] for r in rows) / len(rows), 3), "mean_cost_usd": round(statistics.mean(r[1] for r in rows), 4), "median_wall_s": round(statistics.median(r[2] for r in rows), 1)}

    def paired(a: str, b: str) -> dict:
        both = [(v[a][0], v[b][0]) for v in per.values() if a in v and b in v]
        oa, ob = sum(1 for x, y in both if x and not y), sum(1 for x, y in both if y and not x)
        return {"a": a, "b": b, "tasks": len(both), "a_resolved": sum(x for x, _ in both), "b_resolved": sum(y for _, y in both), "only_a": oa, "only_b": ob, "mcnemar_p": mcnemar(oa, ob)}

    comps = [paired("haiku", "ladder"), paired("sonnet", "ladder"), paired("opus", "ladder"), paired("ladder_no_review", "ladder"), paired("haiku_harness", "ladder")]

    # Ladder paths and the reviewer's calls.
    paths: dict = {}
    for arm in ("ladder", "ladder_no_review"):
        final_tier: Counter = Counter()
        by_model: dict = defaultdict(float)
        reviews = 0
        review_cost = 0.0
        sessions = 0
        conf = Counter()  # (approved, correct)
        escalate_reasons: Counter = Counter()
        for (a, task), t in ladder_trials.items():
            if a != arm:
                continue
            ws = None
            for p in t["run"].get("trajectory", []):
                if p.endswith("ladder.json"):
                    ws = KIT / p
            if not ws or not ws.exists():
                continue
            try:
                rec = json.loads(ws.read_text())
            except Exception:
                continue
            journals = ws.parent.parent / "journals" / ".harness" / "runs"
            atts = rec.get("attempts", [])
            if atts:
                final_tier[atts[-1]["model"].split("@")[0]] += 1
            for m, c in (rec.get("by_model") or {}).items():
                by_model[m] += c
            for at in atts:
                sessions += 1
                d = at.get("decision", "")
                if d.startswith("escalated"):
                    escalate_reasons["reviewer rejected" if "reviewer" in d else "checks rejected" if "rejected its result" in d else "no result"] += 1
                if at.get("review"):
                    reviews += 1
                    review_cost += at["review"]["session"].get("cost_usd") or 0.0
                    ok = attempt_correct(bench, task, journals / at["run_id"] / "result.json", gold)
                    if ok is not None:
                        conf[(at["review"]["approved"], ok)] += 1
        n = sum(final_tier.values())
        paths[arm] = {
            "trials": n,
            "accepted_at": dict(final_tier),
            "sessions_per_trial": round(sessions / n, 2) if n else None,
            "escalations": dict(escalate_reasons),
            "reviews": reviews,
            "mean_review_cost_usd": round(review_cost / reviews, 4) if reviews else None,
            "cost_share_by_model": {m: round(c / sum(by_model.values()), 3) for m, c in sorted(by_model.items())} if by_model else {},
            "reviewer": {
                "approved_correct": conf[(True, True)], "approved_wrong": conf[(True, False)],
                "rejected_correct": conf[(False, True)], "rejected_wrong": conf[(False, False)],
            } if conf else None,
        }

    # The oracle ladder: move up exactly when the tier's own answer is wrong.
    oracle = {"n": 0, "resolved": 0, "cost": 0.0}
    for v in per.values():
        if not all(k in v for k in ("haiku", "sonnet", "opus")):
            continue
        oracle["n"] += 1
        cost = v["haiku"][1]
        ok = v["haiku"][0]
        if not ok:
            cost += v["sonnet"][1]
            ok = v["sonnet"][0]
            if not ok:
                cost += v["opus"][1]
                ok = v["opus"][0]
        oracle["resolved"] += ok
        oracle["cost"] += cost
    if oracle["n"]:
        oracle = {"n": oracle["n"], "resolved": oracle["resolved"], "rate": round(oracle["resolved"] / oracle["n"], 3), "mean_cost_usd": round(oracle["cost"] / oracle["n"], 4)}
    return {"arms": arms_out, "comparisons": comps, "ladder": paths, "oracle_ladder": oracle}


def main() -> None:
    out = {b: bench_summary(b) for b in BENCHES}
    pooled: dict = defaultdict(lambda: {"n": 0, "resolved": 0, "cost": 0.0})
    for b in BENCHES:
        for arm, a in out[b]["arms"].items():
            p = pooled[arm]
            p["n"] += a["n"]
            p["resolved"] += a["resolved"]
            p["cost"] += a["mean_cost_usd"] * a["n"]
    out["pooled"] = {arm: {"n": p["n"], "resolved": p["resolved"], "rate": round(p["resolved"] / p["n"], 3), "mean_cost_usd": round(p["cost"] / p["n"], 4)} for arm, p in pooled.items() if p["n"]}
    o = [out[b]["oracle_ladder"] for b in BENCHES if out[b]["oracle_ladder"].get("n")]
    if o:
        n = sum(x["n"] for x in o)
        out["pooled"]["oracle_ladder"] = {"n": n, "resolved": sum(x["resolved"] for x in o), "rate": round(sum(x["resolved"] for x in o) / n, 3), "mean_cost_usd": round(sum(x["mean_cost_usd"] * x["n"] for x in o) / n, 4)}
    (RES / "engine3-summary.json").write_text(json.dumps(out, indent=2) + "\n")
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()

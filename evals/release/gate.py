#!/usr/bin/env python3
"""The release gate (design doc 23 §4): GO, NO-GO or INCOMPLETE for a HarnessKit release.

  python3 evals/release/gate.py                  # tier A (offline) and tier B (the release runs, if recorded)
  python3 evals/release/gate.py --skip-components --out evals/release/results/gate

Tier A runs here, offline: the components regression check, grader sanity on every plucked task,
suite freshness, and the engine's localization floor (from evals/release/results/engine-loc.json,
written by engine_loc.py). Tier B reads the four release experiments' recorded trials, grades and
journals (fetched from Modal), and applies evals/release/criteria.json:

  completeness and infrastructure errors; no harm per harness and pooled (task-clustered bootstrap);
  the pooled lift; reliability (pass^2); runs ended failed; false rejections of hard checks
  (replayed against the grader); support calibration; token cost.

Exit 0 GO, 3 NO-GO, 4 INCOMPLETE (something required has not run yet).
"""

import argparse
import json
import os
import random
import subprocess
import sys
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.dirname(os.path.dirname(HERE))
RESULTS = os.path.join(KIT, "evals", "experiments", "results")
JOURNALS = os.path.join(KIT, ".harness", "modal", "journals", "results", "shards")
sys.path.insert(0, os.path.join(KIT, "evals", "gates"))
import replay  # noqa: E402

PASS, FAIL, WARN, MISSING = "pass", "fail", "warn", "missing"


def check(name, status, value, detail=""):
    return {"check": name, "status": status, "value": value, "detail": detail}


# ------------------------------------------------------------------ tier A


def run(cmd, timeout=3600):
    r = subprocess.run(cmd, cwd=KIT, capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout, r.stderr


def tier_a(crit, skip_components):
    out = []
    if skip_components:
        out.append(check("components_regression", MISSING, None, "skipped (--skip-components)"))
    else:
        code, so, se = run(["node", "ts/src/evals/cli.ts", "check", "--crash-stride", "5", "--out", os.path.join(KIT, ".harness", "release-check")])
        line = next((l for l in (so + se).splitlines() if l.startswith("regression check")), f"exit {code}")
        out.append(check("components_regression", PASS if code == 0 else FAIL, code, line))
    code, so, se = run(["node", "ts/src/evals/release/sanity.ts", "--json"])
    try:
        rows = json.loads(so)
        broken = [f"{r['harness']}: {b['task']} ({b['why']})" for r in rows for b in r["broken"]]
        n = sum(r["tasks"] for r in rows)
        out.append(check("grader_sanity", FAIL if broken else PASS, n, "; ".join(broken) or f"oracle resolves and the empty answer fails on all {n} plucked tasks"))
    except json.JSONDecodeError:
        out.append(check("grader_sanity", FAIL, None, (se or so)[-400:]))
    code, so, se = run([sys.executable, "-I", os.path.join(HERE, "pluck.py"), "--check"])
    suite = json.load(open(os.path.join(HERE, "suite.json")))
    holdout = {t for h in suite["harnesses"].values() for t in h["holdout"]}
    leaked = set()
    for exp in os.listdir(RESULTS) if os.path.isdir(RESULTS) else []:
        if exp.startswith(("release-1-", "release-1b-")):
            continue
        g = os.path.join(RESULTS, exp, "grades.jsonl")
        if os.path.exists(g):
            leaked |= {json.loads(l)["key"].split("|")[0] for l in open(g)} & holdout
    fresh = code == 0 and not leaked
    out.append(check("suite_fresh", PASS if fresh else FAIL, len(holdout), (so + se).strip() + (f"; holdout tasks used elsewhere: {sorted(leaked)[:5]}" if leaked else "")))
    floor = crit["tier_a"]["engine_localization_floor"]
    path = os.path.join(HERE, "results", "engine-loc.json")
    if os.path.exists(path):
        s = json.load(open(path))["summary"].get(floor["slice"], {})
        v = s.get("acc_at_5")
        out.append(check("engine_localization_floor", PASS if v is not None and v >= floor["acc_at_5_min"] else FAIL, v, f"engine locate Acc@5 on the {floor['slice']} triage tasks (min {floor['acc_at_5_min']}); Acc@1 {s.get('acc_at_1')}"))
    else:
        out.append(check("engine_localization_floor", MISSING, None, "run evals/release/engine_loc.py --slice both --out evals/release/results/engine-loc.json"))
    return out


# ------------------------------------------------------------------ tier B


def bootstrap_lower(diffs, level, B, seed):
    if not diffs:
        return None, None
    rng = random.Random(seed)
    n = len(diffs)
    means = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n for _ in range(B))
    lo = means[int((1 - level) / 2 * B)]
    hi = means[int((1 + level) / 2 * B) - 1]
    return round(sum(diffs) / n, 4), (round(lo, 4), round(hi, 4))


def load_experiment(exp):
    d = os.path.join(RESULTS, exp)
    trials, grades = [], {}
    if os.path.exists(os.path.join(d, "trials.jsonl")):
        trials = [json.loads(l) for l in open(os.path.join(d, "trials.jsonl"))]
    if os.path.exists(os.path.join(d, "grades.jsonl")):
        for l in open(os.path.join(d, "grades.jsonl")):
            g = json.loads(l)
            grades[g["key"]] = g["grade"]
    return trials, grades


def key_of(t):
    return f"{t['task']}|{t['agent']}|{t['condition']}|{t['model']}|{t['trial']}"


def run_outcomes(exp):
    """Harnessed journals: (task, trial) → run.finished outcome and worst support label."""
    out = {}
    base = os.path.join(JOURNALS, exp)
    for dp, _dn, fn in os.walk(base):
        if "journal.jsonl" not in fn or "harnessed" not in dp:
            continue
        parts = dp.split(os.sep)
        i = parts.index("workspaces")
        task, arm = parts[i + 1], parts[i + 2]
        trial = int(arm.rsplit("-t", 1)[1])
        fin = None
        for l in open(os.path.join(dp, "journal.jsonl")):
            e = json.loads(l)
            if e["type"] == "run.finished":
                fin = e["data"]
        if fin is None:
            continue
        labels = list((fin.get("support") or {}).values())
        worst = "unverified" if "unverified" in labels else "partial" if "partial" in labels else "verified"
        prev = out.get((task, trial))
        # A run with several journals (multi, candidates): failed if any failed, the worst support.
        if prev:
            rank = {"verified": 0, "partial": 1, "unverified": 2}
            worst = max(worst, prev["support"], key=lambda s: rank[s])
            fin = fin if fin.get("outcome") == "failed" else {"outcome": prev["outcome"]}
        out[(task, trial)] = {"outcome": fin.get("outcome"), "support": worst}
    return out


def tier_b(crit, suite):
    tb = crit["tier_b"]
    B, seed = crit["bootstrap"]["B"], crit["bootstrap"]["seed"]
    checks, per, pooled_diffs = [], {}, []
    complete = True
    for harness, exp in crit["experiments"].items():
        trials, grades = load_experiment(exp)
        prereg = json.load(open(os.path.join(KIT, "evals", "experiments", f"{exp}.json")))
        expected = prereg["sample_size"]["tasks"] * prereg["trials"] * sum(len(ag["conditions"]) for ag in prereg["agents"]) * len(prereg["models"])
        if not trials:
            per[harness] = {"experiment": exp, "status": "not run"}
            checks.append(check(f"{harness}: recorded", MISSING, 0, f"no trials recorded for {exp}"))
            complete = False
            continue
        graded = [t for t in trials if key_of(t) in grades]
        recorded_ok = len(graded) >= expected
        complete &= recorded_ok
        checks.append(check(f"{harness}: recorded", PASS if recorded_ok else MISSING, f"{len(graded)}/{expected}", "graded trials / pre-registered trials"))
        errs = sum(1 for t in trials if (t.get("run") or {}).get("exit") in ("error", "crashed", "timeout"))
        rate = errs / len(trials)
        checks.append(check(f"{harness}: infrastructure errors", PASS if rate <= tb["max_infra_error_rate"] else FAIL, round(rate, 3), f"{errs} of {len(trials)} trials (max {tb['max_infra_error_rate']})"))
        res = defaultdict(lambda: defaultdict(dict))
        tokens = defaultdict(list)
        for t in graded:
            res[t["task"]][t["condition"]][t["trial"]] = 1 if grades[key_of(t)]["pass"] else 0
            u = (t.get("run") or {}).get("usage") or {}
            tok = (u.get("input_tokens") or 0) + (u.get("output_tokens") or 0) + (u.get("cached_input_tokens") or 0)
            tokens[t["condition"]].append(tok)
        tasks = [k for k, v in res.items() if v.get("bare") and v.get("harnessed")]
        diffs = [sum(res[k]["harnessed"].values()) / len(res[k]["harnessed"]) - sum(res[k]["bare"].values()) / len(res[k]["bare"]) for k in tasks]
        pooled_diffs += diffs
        est, ci = bootstrap_lower(diffs, tb["no_harm_per_harness"]["ci_level"], B, seed)
        rate_of = lambda c: round(sum(sum(res[k][c].values()) / len(res[k][c]) for k in tasks) / len(tasks), 3) if tasks else None
        two = [k for k in tasks if len(res[k]["bare"]) >= 2 and len(res[k]["harnessed"]) >= 2]
        hat2 = lambda c: round(sum(1 for k in two if all(res[k][c].values())) / len(two), 3) if two else None
        at2 = lambda c: round(sum(1 for k in tasks if any(res[k][c].values())) / len(tasks), 3) if tasks else None
        lb = tb["no_harm_per_harness"]["lower_bound_min"]
        checks.append(check(f"{harness}: no harm", PASS if ci and ci[0] >= lb else FAIL, ci and ci[0], f"delta {est} (90% CI {ci}), lower bound must be >= {lb}"))
        if two:
            rel = hat2("harnessed") - hat2("bare")
            checks.append(check(f"{harness}: reliability pass^2", PASS if rel >= tb["reliability"]["harnessed_minus_bare_min"] else FAIL, round(rel, 3), f"pass^2 bare {hat2('bare')} harnessed {hat2('harnessed')} over {len(two)} tasks with 2 trials"))
        else:
            checks.append(check(f"{harness}: reliability pass^2", MISSING, None, "needs 2 trials per task"))
        outcomes = run_outcomes(exp)
        h_trials = [t for t in trials if t["condition"] == "harnessed"]
        failed = sum(1 for t in h_trials if (outcomes.get((t["task"], t["trial"])) or {}).get("outcome") == "failed" or (t.get("run") or {}).get("exit") == "failed")
        fr = failed / len(h_trials) if h_trials else 0
        checks.append(check(f"{harness}: runs ended failed", PASS if fr <= tb["max_failed_run_rate"] else FAIL, round(fr, 3), f"{failed} of {len(h_trials)} harnessed trials"))
        # Support calibration: resolve rate per support label.
        by_support = defaultdict(list)
        for t in h_trials:
            o = outcomes.get((t["task"], t["trial"]))
            if o and key_of(t) in grades:
                by_support[o["support"]].append(1 if grades[key_of(t)]["pass"] else 0)
        cal = {k: (round(sum(v) / len(v), 3), len(v)) for k, v in by_support.items()}
        v, u = cal.get("verified"), cal.get("unverified")
        inverted = bool(v and u and v[1] >= 5 and u[1] >= 5 and u[0] > v[0])
        checks.append(check(f"{harness}: support calibration", WARN if inverted else PASS, cal, "resolve rate (trials) per support label; verified should resolve at least as often as unverified"))
        ratio = round((sum(tokens["harnessed"]) / max(1, len(tokens["harnessed"]))) / max(1, sum(tokens["bare"]) / max(1, len(tokens["bare"]))), 3) if tokens["bare"] else None
        tr = tb["token_ratio"]
        checks.append(check(f"{harness}: token ratio", MISSING if ratio is None else FAIL if ratio > tr["fail_above"] else WARN if ratio > tr["warn_above"] else PASS, ratio, f"harnessed / bare mean tokens per trial (warn > {tr['warn_above']}, fail > {tr['fail_above']})"))
        per[harness] = {"experiment": exp, "tasks": len(tasks), "resolve_bare": rate_of("bare"), "resolve_harnessed": rate_of("harnessed"), "delta": est, "ci90": ci, "pass_hat_2": {"bare": hat2("bare"), "harnessed": hat2("harnessed")}, "pass_at_2": {"bare": at2("bare"), "harnessed": at2("harnessed")}, "failed_runs": failed, "support": cal, "token_ratio": ratio}

    # Gate health: replay the release journals against the graders (research and triage benchmarks).
    exps = [e for e in crit["experiments"].values() if os.path.isdir(os.path.join(JOURNALS, e))]
    if exps:
        rows = [r for r in replay.replay(exps)["rows"] if not r["pass"] and r["correct"] is not None]
        hard = [r for r in rows if not r["soft"]]
        fr = sum(1 for r in hard if r["correct"]) / len(hard) if hard else 0.0
        checks.append(check("hard checks: false rejections", PASS if fr <= tb["max_hard_false_rejection_rate"] else FAIL, round(fr, 3), f"{sum(1 for r in hard if r['correct'])} of {len(hard)} hard rejections were of right work; all rejections: {sum(1 for r in rows if r['correct'])} of {len(rows)}"))
    else:
        checks.append(check("hard checks: false rejections", MISSING, None, "no release journals fetched yet"))

    if pooled_diffs:
        np_ = tb["no_harm_pooled"]
        est, ci = bootstrap_lower(pooled_diffs, np_["ci_level"], B, seed)
        checks.append(check("pooled: no harm", PASS if ci[0] >= np_["lower_bound_min"] else FAIL, ci[0], f"delta {est} over {len(pooled_diffs)} tasks (90% CI {ci}), lower bound must be >= {np_['lower_bound_min']}"))
        checks.append(check("pooled: lift", PASS if est >= tb["lift_pooled_point_min"] else FAIL, est, f"point estimate must be >= {tb['lift_pooled_point_min']}"))
    else:
        checks.append(check("pooled: no harm", MISSING, None, "no release runs recorded"))
        checks.append(check("pooled: lift", MISSING, None, "no release runs recorded"))
    return checks, per, complete


# ------------------------------------------------------------------ report


def markdown(report):
    icon = {PASS: "✅", FAIL: "❌", WARN: "⚠️", MISSING: "…"}
    lines = [f"# Release gate: {report['verdict']}", "", f"Criteria: `evals/release/criteria.json` ({report['release']})", ""]
    for tier in ("tier_a", "tier_b"):
        lines += [f"## {'Tier A (offline)' if tier == 'tier_a' else 'Tier B (release runs)'}", "", "| Check | Status | Value | Detail |", "|---|---|---|---|"]
        for c in report[tier]:
            lines.append(f"| {c['check']} | {icon[c['status']]} {c['status']} | {json.dumps(c['value']) if not isinstance(c['value'], (int, float, str, type(None))) else c['value']} | {c['detail']} |")
        lines.append("")
    if report["per_harness"]:
        lines += ["## Per harness", "", "| Harness | Tasks | Bare | Harnessed | Delta (90% CI) | pass^2 bare → harnessed | Token ratio |", "|---|---|---|---|---|---|---|"]
        for h, p in report["per_harness"].items():
            if p.get("status") == "not run":
                lines.append(f"| {h} | — | — | — | not run | — | — |")
            else:
                lines.append(f"| {h} | {p['tasks']} | {p['resolve_bare']} | {p['resolve_harnessed']} | {p['delta']} {p['ci90']} | {p['pass_hat_2']['bare']} → {p['pass_hat_2']['harnessed']} | {p['token_ratio']} |")
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-components", action="store_true", help="skip the components regression check (minutes)")
    ap.add_argument("--out", help="write <out>.json and <out>.md")
    ap.add_argument("--map", help="dry run on other rounds: harness=experiment,... (e.g. research=lift-musique-ans-adaptive-modal)")
    a = ap.parse_args()
    crit = json.load(open(os.path.join(HERE, "criteria.json")))
    if a.map:
        crit["experiments"] = dict(kv.split("=", 1) for kv in a.map.split(","))
        crit["release"] += " (DRY RUN on " + ", ".join(crit["experiments"].values()) + ")"
    suite = json.load(open(os.path.join(HERE, "suite.json")))
    ta = tier_a(crit, a.skip_components)
    tb, per, complete = tier_b(crit, suite)
    statuses = [c["status"] for c in ta + tb]
    verdict = "NO-GO" if FAIL in statuses else "INCOMPLETE" if MISSING in statuses or not complete else "GO"
    report = {"release": crit["release"], "verdict": verdict, "tier_a": ta, "tier_b": tb, "per_harness": per}
    md = markdown(report)
    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        json.dump(report, open(f"{a.out}.json", "w"), indent=1)
        open(f"{a.out}.md", "w").write(md)
    print(md)
    sys.exit({"GO": 0, "NO-GO": 3, "INCOMPLETE": 4}[verdict])


if __name__ == "__main__":
    main()

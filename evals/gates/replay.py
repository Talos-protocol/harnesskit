#!/usr/bin/env python3
"""Causal replay of gate verdicts against benchmark truth (doc 17 "causal replay").

For every gate verdict journaled in a benchmark round, find the submission the
gate judged, grade that submission with the benchmark's own grader, and label
the verdict:

  - a rejection of work that was right is a FALSE rejection,
  - a pass of work that was wrong is a MISS.

Per gate (and per rejection kind) this gives:

  precision   = rejections of wrong work / all rejections
  catch rate  = rejections of wrong work / all wrong submissions the gate saw

and per run what the rejection did: helped (wrong -> right), hurt
(right -> wrong or failed), or neither.

No model and no network. Graders mirror ts/src/evals/external/public-bench.ts:
MuSiQue exact match over the answer and its aliases, SWE-bench Lite file
Acc@1, and Polyglot's hidden unittest suite run on the solution file as it
was at the moment of the rejection (reconstructed from the journaled
code_create / code_edit calls).

Usage:
  python3 evals/gates/replay.py                    # every round under .harness/modal/journals
  python3 evals/gates/replay.py --out evals/gates/results/latest.json --md evals/gates/results/latest.md
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path

KIT = Path(__file__).resolve().parents[2]
DATA = KIT / "evals" / "external" / "data"
JOURNALS = KIT / ".harness" / "modal" / "journals" / "results" / "shards"
RESULTS = KIT / "evals" / "experiments" / "results"

# Gates whose verdict only annotates the case; they never block (recorded for completeness).
SOFT_GATES = {"investigation.repro", "finalize.probes"}


# ------------------------------------------------------------------ graders


def normalize_answer(s: str) -> str:
    s = s.lower()
    s = re.sub(r"[^\w\s]|_", " ", s)
    s = re.sub(r"\b(a|an|the)\b", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def answer_scores(pred: str, golds: list[str]) -> tuple[int, float]:
    p = normalize_answer(pred)
    em, f1 = 0, 0.0
    for g in golds:
        gn = normalize_answer(g)
        if p == gn:
            em = 1
        pt, gt = p.split(), gn.split()
        counts = Counter(gt)
        same = 0
        for t in pt:
            if counts[t] > 0:
                same += 1
                counts[t] -= 1
        if same:
            prec, rec = same / len(pt), same / len(gt)
            f1 = max(f1, 2 * prec * rec / (prec + rec))
    return em, round(f1, 4)


def norm_path(p: str) -> str:
    p = p.strip()
    p = re.sub(r"^(?:\./|a/|b/)", "", p)
    p = re.sub(r"#.*$", "", p)
    return re.sub(r"(:\d+)+(-\d+)?$", "", p)


class Musique:
    id = "musique"

    def __init__(self) -> None:
        self.rows = {r["id"]: r for r in map(json.loads, open(DATA / "musique-ans" / "tasks.jsonl"))}

    def grade(self, task: str, payload: dict, _ctx: "RunCtx") -> dict:
        r = self.rows[task]
        a = str(payload.get("answer") or "")
        em, f1 = answer_scores(a, [r["answer"], *r.get("answer_aliases", [])]) if a else (0, 0.0)
        return {"correct": em == 1, "em": em, "f1": f1, "answer": a[:120], "gold": r["answer"]}


class SweLoc:
    id = "swe-loc"

    def __init__(self) -> None:
        self.rows = {r["instance_id"]: r for r in map(json.loads, open(DATA / "swe-bench-lite-loc" / "tasks.jsonl"))}

    def grade(self, task: str, payload: dict, _ctx: "RunCtx") -> dict:
        gold = set(self.rows[task]["gold_files"])
        hyps = payload.get("hypotheses") or []
        files: list[str] = []
        for h in hyps if isinstance(hyps, list) else []:
            for loc in (h.get("locations") or []) if isinstance(h, dict) else []:
                f = norm_path(str(loc))
                if f and f not in files:
                    files.append(f)
        # A submission without hypotheses (e.g. a duplicate claim) is graded on its component.
        if not files and payload.get("component"):
            files = [norm_path(str(payload["component"]))]
        return {"correct": bool(files[:1]) and files[0] in gold, "acc_at_3": any(f in gold for f in files[:3]), "predicted": files[:5], "gold": sorted(gold)}


class Polyglot:
    id = "polyglot"

    def __init__(self) -> None:
        self.dir = DATA / "aider-polyglot-python"
        self._cache: dict[tuple[str, str], dict] = {}

    def conf(self, task: str) -> dict:
        return json.loads((self.dir / task / ".meta" / "config.json").read_text())

    def grade(self, task: str, _payload: dict, ctx: "RunCtx") -> dict:
        conf = self.conf(task)
        files = {Path(f).name: ctx.files.get(Path(f).name) for f in conf["files"]["solution"]}
        if any(v is None for v in files.values()):
            return {"correct": None, "why": "solution file not reconstructable"}
        key = (task, json.dumps(files, sort_keys=True))
        if key in self._cache:
            return {**self._cache[key], "approx": ctx.approx}
        tree = Path(tempfile.mkdtemp(prefix="hk-replay-"))
        try:
            for name, text in files.items():
                (tree / name).write_text(text)
            for t in conf["files"]["test"]:
                shutil.copy(self.dir / task / t, tree / Path(t).name)
            mod = Path(conf["files"]["test"][0]).stem
            r = subprocess.run([sys.executable, "-E", "-s", "-m", "unittest", mod], cwd=tree, capture_output=True, text=True, timeout=120, env={"PATH": os.environ.get("PATH", ""), "HOME": str(tree), "PYTHONDONTWRITEBYTECODE": "1", "LANG": "C.UTF-8"})
            out = r.stdout + r.stderr
            ran = int((re.search(r"^Ran (\d+) tests?", out, re.M) or [0, 0])[1])
            failed = re.search(r"^FAILED \((.*)\)$", out, re.M)
            res = {"correct": r.returncode == 0 and ran > 0 and not failed, "tests_ran": ran, "failed": failed[1] if failed else None}
        except subprocess.TimeoutExpired:
            res = {"correct": False, "timed_out": True}
        finally:
            shutil.rmtree(tree, ignore_errors=True)
        self._cache[key] = res
        return {**res, "approx": ctx.approx}


def bench_for(experiment: str):
    if "musique" in experiment or "research" in experiment:
        return "musique"
    if "swe-bench" in experiment or "triage" in experiment:
        return "swe-loc"
    if "polyglot" in experiment:
        return "polyglot"
    return None


# ------------------------------------------------------------------ journals


@dataclass
class RunCtx:
    """What the replay knows about the work tree while walking one journal."""

    files: dict[str, str] = field(default_factory=dict)  # basename -> content (solution files only)
    approx: bool = False  # a shell command may have written a solution file


WRITES = re.compile(r"(>|\btee\b|sed\s+-i|\bmv\b|\bcp\b|perl\s+-pi|python[0-9.]*\s+-c)")


def walk_journal(path: Path, bench, task: str, polyglot_files: set[str]) -> dict:
    events = [json.loads(line) for line in open(path)]
    calls: dict[str, dict] = {}
    ctx = RunCtx()
    if bench.id == "polyglot":
        conf = bench.conf(task)
        for f in conf["files"]["solution"]:
            ctx.files[Path(f).name] = (bench.dir / task / f).read_text()
    submission = None
    submitted_files: dict[str, str] = {}
    verdicts = []
    finished = None
    for e in events:
        t, d = e["type"], e.get("data", {})
        if t == "tool.call":
            calls[d.get("call_id")] = d
            if str(d.get("name", "")).startswith("submit_"):
                submission = d.get("input") or {}
                submitted_files = dict(ctx.files)
        elif t == "tool.result" and bench.id == "polyglot":
            c = calls.get(d.get("call_id"))
            if not c or d.get("is_error"):
                continue
            inp = c.get("input") or {}
            name = Path(str(inp.get("path", ""))).name
            if c["name"] == "code_create" and name in polyglot_files:
                ctx.files[name] = str(inp.get("content", ""))
            elif c["name"] == "code_edit" and name in polyglot_files and name in ctx.files:
                ctx.files[name] = ctx.files[name].replace(str(inp.get("old", "")), str(inp.get("new", "")), 1)
            elif c["name"] == "shell_run" and any(f in str(inp.get("command", "")) for f in polyglot_files) and WRITES.search(str(inp.get("command", ""))):
                ctx.approx = True
        elif t == "verify.result":
            verdicts.append({"seq": e.get("seq"), "phase": d.get("phase"), "gate": d.get("gate"), "pass": d.get("pass"), "evidence": {k: v for k, v in d.items() if k not in ("phase", "gate", "pass")}, "submission": submission, "files": submitted_files if bench.id == "polyglot" else None, "approx": ctx.approx})
        elif t == "run.finished":
            finished = d
    return {"verdicts": verdicts, "finished": finished}


NON_ANSWER = re.compile(r"\b(not (specified|mentioned|available|found|provided|stated|given|known|determinable)|unknown|no (information|record|data|answer)|cannot be (determined|found)|unable to (determine|find)|insufficient (information|data))\b", re.I)


def kind_of(v: dict) -> str:
    """The rejection's reason. Older rounds did not journal it; it is inferred from the submission the way the gate decides."""
    ev = v["evidence"]
    if ev.get("kind"):
        return str(ev["kind"])
    sub = v.get("submission") or {}
    if v["gate"] == "answer.supported":
        a = str(sub.get("answer") or "").strip()
        if not a:
            return "empty"
        if len(a) <= 120 and NON_ANSWER.search(a):
            return "non_answer"
        return "unverified"
    if v["gate"] == "investigation":
        if str(sub.get("duplicate_of") or "").strip():
            return "duplicate"
        return "root_cause_or_grounding"
    if v["gate"] == "solution":
        codes = ev.get("exit_codes") or {}
        parts = []
        if ev.get("changed") == 0:
            parts.append("no_diff")
        if ev.get("unmapped"):
            parts.append("unmapped_requirements")
        if codes.get("mapped") not in (0, None):
            parts.append("model_tests_fail")
        if codes.get("full") not in (0, None):
            parts.append("suite_fails")
        if codes.get("lint") not in (0, None):
            parts.append("lint")
        return "+".join(parts) or "other"
    return "-"


def load_truth(experiment: str) -> tuple[dict, dict]:
    """Final grades and trial exits of the harnessed arm, keyed by (task, trial)."""
    grades, trials = {}, {}
    d = RESULTS / experiment
    if (d / "grades.jsonl").exists():
        for line in open(d / "grades.jsonl"):
            g = json.loads(line)
            task, agent, cond, _model, trial = g["key"].split("|")
            if cond == "harnessed":
                grades[(task, agent, int(trial))] = g["grade"]
    if (d / "trials.jsonl").exists():
        for line in open(d / "trials.jsonl"):
            r = json.loads(line)
            if r.get("condition") == "harnessed":
                trials[(r["task"], r["agent"], int(r["trial"]))] = (r.get("run") or {}).get("exit")
    return grades, trials


def replay(experiments: list[str]) -> dict:
    benches = {"musique": Musique, "swe-loc": SweLoc, "polyglot": Polyglot}
    cache: dict[str, object] = {}
    rows = []
    runs = []
    for exp in experiments:
        bid = bench_for(exp)
        if not bid:
            continue
        bench = cache.setdefault(bid, benches[bid]())
        grades, trials = load_truth(exp)
        for dp, _dn, fn in os.walk(JOURNALS / exp):
            if "journal.jsonl" not in fn:
                continue
            parts = Path(dp).parts
            i = parts.index("workspaces")
            task, arm = parts[i + 1], parts[i + 2]
            if "harnessed" not in arm:
                continue
            trial = int(re.search(r"-t(\d+)$", arm)[1])
            agent = arm.split("-harnessed")[0]
            poly = {Path(f).name for f in bench.conf(task)["files"]["solution"]} if bid == "polyglot" else set()
            j = walk_journal(Path(dp) / "journal.jsonl", bench, task, poly)
            final = grades.get((task, agent, trial))
            run = {"experiment": exp, "bench": bid, "task": task, "agent": agent, "trial": trial, "exit": trials.get((task, agent, trial)), "outcome": (j["finished"] or {}).get("outcome"), "final_pass": final["pass"] if final else None, "verdicts": []}
            for v in j["verdicts"]:
                # Bookkeeping verdicts (doc 22): a decider's acceptance, a vote, the best-attempt fallback and the support label.
                if v["gate"].endswith(".accepted") or v["gate"] in ("vote", "best_attempt", "support") or v["submission"] is None:
                    continue
                # Inconclusive and advisory (calibrated) failures did not reject the work: count them apart.
                status = v["evidence"].get("status")
                g = bench.grade(task, v["submission"], RunCtx(files=v["files"] or {}, approx=v["approx"]))
                soft = v["gate"] in SOFT_GATES or v["evidence"].get("hard") is False
                row = {"experiment": exp, "bench": bid, "task": task, "trial": trial, "gate": v["gate"], "pass": v["pass"] or status in ("inconclusive", "advisory"), "status": status, "kind": kind_of(v) if not v["pass"] else "-", "soft": soft, "correct": g.get("correct"), "grade": g}
                rows.append(row)
                run["verdicts"].append(row)
            runs.append(run)
    return {"rows": rows, "runs": runs}


# ------------------------------------------------------------------ report


def ratio(a: int, b: int) -> float | None:
    return round(a / b, 3) if b else None


def summarize(rows: list[dict], runs: list[dict]) -> dict:
    by_gate: dict[tuple, dict] = defaultdict(lambda: Counter())
    for r in rows:
        if r["correct"] is None:
            by_gate[(r["bench"], r["gate"], "*")]["ungradable"] += 1
            continue
        for key in ((r["bench"], r["gate"], "*"), (r["bench"], r["gate"], r["kind"]) if not r["pass"] else None):
            if key is None:
                continue
            c = by_gate[key]
            c["seen"] += 1
            c["wrong"] += not r["correct"]
            if r["pass"]:
                c["passed"] += 1
                c["missed"] += not r["correct"]
            else:
                c["rejected"] += 1
                c["false_rejections"] += bool(r["correct"])
    gates = []
    for (bench, gate, kind), c in sorted(by_gate.items()):
        rej, fr = c["rejected"], c["false_rejections"]
        gates.append({
            "bench": bench, "gate": gate, "kind": kind, "soft": gate in SOFT_GATES,
            "seen": c["seen"], "rejected": rej, "false_rejections": fr,
            "precision": ratio(rej - fr, rej),
            "catch_rate": ratio(rej - fr, c["wrong"]) if kind == "*" else None,
            "missed": c["missed"] if kind == "*" else None,
            "ungradable": c["ungradable"],
        })
    # Run-level effect of rejections: compare the first rejected submission with the run's final grade.
    effect = defaultdict(Counter)
    for run in runs:
        rejected = [v for v in run["verdicts"] if not v["pass"] and not v["soft"] and v["correct"] is not None]
        k = (run["bench"],)
        effect[k]["runs"] += 1
        if run["outcome"] == "failed" or run["exit"] not in ("success", None):
            effect[k]["runs_failed"] += 1
        if not rejected:
            continue
        effect[k]["runs_with_rejection"] += 1
        first = rejected[0]["correct"]
        final = bool(run["final_pass"])
        if run["outcome"] == "failed":
            effect[k]["failed_after_rejection"] += 1
            effect[k]["failed_after_rejection_but_some_rejected_attempt_right"] += any(v["correct"] for v in rejected)
        if not first and final:
            effect[k]["helped"] += 1
        elif first and not final:
            effect[k]["hurt"] += 1
        elif first and final:
            effect[k]["neutral_right"] += 1
        else:
            effect[k]["neutral_wrong"] += 1
    return {"gates": gates, "runs": {k[0]: dict(v) for k, v in effect.items()}, "counterfactual": counterfactual(runs)}


def hard_under_policy(v: dict) -> bool:
    """Would this rejection still block under the doc-22 policy (hard and not dropped)?"""
    sub = v.get("grade") or {}
    if v["bench"] == "polyglot":
        return "no_diff" in v["kind"] or v["kind"] in ("regression", "syntax_error_in_code")
    if v["bench"] == "swe-loc":
        # An unknown duplicate with its own hypotheses is dropped; a missing path is hard unless it resolves.
        if v["kind"] == "duplicate":
            return not sub.get("predicted")
        return v["kind"] in ("root_cause", "duplicate_without_root_cause")
    if v["bench"] == "musique":
        return v["kind"] in ("non_answer", "empty")
    return True


def counterfactual(runs: list[dict]) -> dict:
    """Runs the old policy ended as failed: what the doc-22 policy would have submitted instead."""
    out = defaultdict(Counter)
    for run in runs:
        if run["outcome"] != "failed":
            continue
        c = out[run["bench"]]
        c["failed_runs"] += 1
        rej = [v for v in run["verdicts"] if not v["pass"] and not v["soft"] and v["correct"] is not None]
        if not rej:
            c["no_gate_involved"] += 1
            continue
        # Soft failures end in a submission (best attempt; the latest one where the work lives in the tree).
        pool = [v for v in rej if not hard_under_policy(v)]
        if not pool:
            c["still_failed"] += 1
            continue
        pick = pool[-1]
        c["submitted"] += 1
        c["submitted_right"] += bool(pick["correct"])
    return {b: dict(c) for b, c in out.items()}


def markdown(summary: dict, experiments: list[str]) -> str:
    out = ["# Gate replay", "", f"Rounds: {', '.join(experiments)}", "", "## Per check", "",
           "| Benchmark | Check | Rejection kind | Seen | Rejected | Rejected but right | Precision | Catch rate | Passed but wrong |",
           "|---|---|---|---|---|---|---|---|---|"]
    fmt = lambda x: "—" if x is None else (f"{x:.0%}" if isinstance(x, float) else str(x))
    for g in summary["gates"]:
        out.append(f"| {g['bench']} | {g['gate']}{' (soft)' if g['soft'] else ''} | {g['kind']} | {g['seen']} | {g['rejected']} | {g['false_rejections']} | {fmt(g['precision'])} | {fmt(g['catch_rate'])} | {fmt(g['missed'])} |")
    out += ["", "## What rejections did to runs", "", "| Benchmark | Runs | With a rejection | Helped (wrong→right) | Hurt (right→wrong) | Failed after a rejection | …of which a rejected attempt was right |", "|---|---|---|---|---|---|---|"]
    for b, c in summary["runs"].items():
        out.append(f"| {b} | {c.get('runs', 0)} | {c.get('runs_with_rejection', 0)} | {c.get('helped', 0)} | {c.get('hurt', 0)} | {c.get('failed_after_rejection', 0)} | {c.get('failed_after_rejection_but_some_rejected_attempt_right', 0)} |")
    out += ["", "## Runs that ended failed, under the new policy (doc 22)", "", "| Benchmark | Failed runs | No gate involved | Still failed (hard) | Submitted instead | …and right |", "|---|---|---|---|---|---|"]
    for b, c in summary["counterfactual"].items():
        out.append(f"| {b} | {c.get('failed_runs', 0)} | {c.get('no_gate_involved', 0)} | {c.get('still_failed', 0)} | {c.get('submitted', 0)} | {c.get('submitted_right', 0)} |")
    return "\n".join(out) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("experiments", nargs="*", help="round names under the journals dir (default: all)")
    ap.add_argument("--out", type=Path, help="write the full replay (rows, runs, summary) as JSON")
    ap.add_argument("--md", type=Path, help="write the summary as Markdown")
    a = ap.parse_args()
    exps = a.experiments or sorted(p.name for p in JOURNALS.iterdir() if p.is_dir())
    res = replay(exps)
    summary = summarize(res["rows"], res["runs"])
    md = markdown(summary, exps)
    if a.out:
        a.out.parent.mkdir(parents=True, exist_ok=True)
        a.out.write_text(json.dumps({"experiments": exps, "summary": summary, **res}, indent=1) + "\n")
    if a.md:
        a.md.parent.mkdir(parents=True, exist_ok=True)
        a.md.write_text(md)
    print(md)


if __name__ == "__main__":
    main()

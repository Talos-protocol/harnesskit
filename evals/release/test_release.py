"""Tests for the release suite: plucking and the gate's statistics (python3 -m unittest evals/release/test_release.py)."""

import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import gate  # noqa: E402
import pluck  # noqa: E402


class Pluck(unittest.TestCase):
    def test_deterministic_disjoint_and_never_run(self):
        rounds = pluck.PRE_ROUNDS_FIELD  # release-1 was plucked from these rounds
        a, b = pluck.build(rounds), pluck.build(rounds)
        self.assertEqual(a, b)
        seen, _ = pluck.history(rounds)
        hs = a["harnesses"]
        for name, h in hs.items():
            self.assertEqual(len(h["holdout"]), pluck.SIZES[name])
            self.assertEqual(len(set(h["holdout"])), len(h["holdout"]))
            self.assertFalse(set(h["holdout"]) & seen, name)
            self.assertEqual(sum(h["allocation"].values()), len(h["holdout"]))
        self.assertFalse(set(hs["coding"]["holdout"]) & set(hs["multi"]["holdout"]))

    def test_allocation_is_proportional_with_one_per_stratum(self):
        alloc = pluck.allocate({"a": list(range(60)), "b": list(range(30)), "c": list(range(3))}, 10)
        self.assertEqual(sum(alloc.values()), 10)
        self.assertGreaterEqual(alloc["c"], 1)
        self.assertGreater(alloc["a"], alloc["b"])

    def test_dev_slice_prefers_discriminative_tasks(self):
        outcomes = {"t1": [True, False], "t2": [True, True], "t3": [False, False], "t4": [True, False, False, False]}
        d = pluck.dev_slice(["t1", "t2", "t3", "t4"], outcomes, "s")
        self.assertEqual(d["discriminative"], ["t1", "t4"])
        self.assertEqual(d["regression"], ["t2"])


class Stats(unittest.TestCase):
    def test_bootstrap_interval_contains_the_mean(self):
        diffs = [1, 0, 0, -1, 1, 0.5, 0, 1, 0, 0]
        est, (lo, hi) = gate.bootstrap_lower(diffs, 0.9, 2000, 1)
        self.assertAlmostEqual(est, 0.25)
        self.assertLess(lo, est)
        self.assertGreater(hi, est)
        self.assertEqual(gate.bootstrap_lower([0.0] * 5, 0.9, 200, 1), (0.0, (0.0, 0.0)))


class GateTierB(unittest.TestCase):
    """A synthetic two-trial release run: the harnessed arm resolves more, with one failed run."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.results = os.path.join(self.tmp, "results")
        self.journals = os.path.join(self.tmp, "journals")
        exp = "release-test"
        d = os.path.join(self.results, exp)
        os.makedirs(d)
        tasks = [f"t{i}" for i in range(10)]
        trials, grades = [], []
        for i, t in enumerate(tasks):
            for cond in ("bare", "harnessed"):
                for trial in (1, 2):
                    passed = (i < 4) if cond == "bare" else (i < 7 and not (i == 6 and trial == 2))
                    trials.append({"task": t, "agent": "a", "condition": cond, "model": "m", "trial": trial, "run": {"exit": "success", "usage": {"input_tokens": 100 if cond == "bare" else 150, "output_tokens": 0}}})
                    grades.append({"key": f"{t}|a|{cond}|m|{trial}", "grade": {"pass": passed}})
                    if cond == "harnessed":
                        jd = os.path.join(self.journals, exp, "workspaces", t, f"a-harnessed-m-t{trial}", "journals")
                        os.makedirs(jd)
                        fin = {"outcome": "failed" if (t == "t9" and trial == 1) else "success"}
                        if i == 6:
                            fin["support"] = {"solve": "unverified"}
                        with open(os.path.join(jd, "journal.jsonl"), "w") as f:
                            f.write(json.dumps({"type": "run.finished", "data": fin}) + "\n")
        with open(os.path.join(d, "trials.jsonl"), "w") as f:
            f.writelines(json.dumps(t) + "\n" for t in trials)
        with open(os.path.join(d, "grades.jsonl"), "w") as f:
            f.writelines(json.dumps(g) + "\n" for g in grades)
        prereg_dir = os.path.join(self.tmp, "experiments")
        os.makedirs(prereg_dir)
        json.dump({"sample_size": {"tasks": 10}, "trials": 2, "agents": [{"conditions": ["bare", "harnessed"]}], "models": ["m"]}, open(os.path.join(prereg_dir, f"{exp}.json"), "w"))
        self._saved = (gate.RESULTS, gate.JOURNALS, gate.KIT)
        gate.RESULTS, gate.JOURNALS = self.results, os.path.join(self.tmp, "none")
        self.exp = exp
        self.prereg_dir = prereg_dir

    def tearDown(self):
        gate.RESULTS, gate.JOURNALS, gate.KIT = self._saved

    def test_tier_b_metrics(self):
        crit = json.load(open(os.path.join(HERE, "criteria.json")))
        crit["experiments"] = {"coding": self.exp}
        # Pre-registrations are read from KIT/evals/experiments; point KIT at the temporary tree.
        os.makedirs(os.path.join(self.tmp, "evals"), exist_ok=True)
        os.symlink(self.prereg_dir, os.path.join(self.tmp, "evals", "experiments"))
        gate.KIT = self.tmp
        gate.JOURNALS = self.journals
        checks, per, complete = gate.tier_b(crit, {})
        p = per["coding"]
        self.assertTrue(complete)
        self.assertEqual(p["resolve_bare"], 0.4)
        self.assertEqual(p["resolve_harnessed"], 0.65)
        self.assertEqual(p["pass_hat_2"], {"bare": 0.4, "harnessed": 0.6})
        self.assertEqual(p["pass_at_2"], {"bare": 0.4, "harnessed": 0.7})
        self.assertEqual(p["failed_runs"], 1)
        self.assertEqual(p["token_ratio"], 1.5)
        self.assertEqual(p["support"]["unverified"], (0.5, 2))
        by = {c["check"]: c for c in checks}
        self.assertEqual((by["coding: runs ended failed"]["status"], by["coding: runs ended failed"]["value"]), ("pass", 0.05))  # 1 of 20: at the limit
        self.assertEqual(by["pooled: lift"]["status"], "pass")


if __name__ == "__main__":
    unittest.main()

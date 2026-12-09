# Gate replay

`replay.py` measures the harness's own checks against benchmark truth (design doc 22 §1). It needs
no model and no network.

For every `verify.result` in a round's journals it does three things:
1. finds the submission the gate judged;
2. grades that submission with the benchmark's grader:
   - MuSiQue: exact match;
   - SWE-bench Lite: file Acc@1;
   - Polyglot: the hidden unittest suite, run on the solution file rebuilt from the journaled edits;
3. labels each rejection as either a rejection of wrong work or a **false rejection** (the work was right).

```bash
python3 evals/gates/replay.py                                   # every round under .harness/modal/journals
python3 evals/gates/replay.py lift-swe-bench-lite-loc-adaptive-modal --out evals/gates/results/x.json --md evals/gates/results/x.md
harnesskit memory calibrate evals/gates/results/x.json          # feed the labels to gate calibration
```

The report has three parts:
- **Per check**, by rejection kind: rejections, rejections of right work, precision, catch rate,
  and passes of wrong work.
- **What rejections did to runs:**
  - helped: a wrong first attempt became a right result;
  - hurt: a right first attempt became a wrong or failed result;
  - runs that failed after a rejection.
- **Counterfactual**: for the runs that ended failed, what the doc-22 policy would have submitted
  instead, and whether it was right.

Inputs:
- the journals under `.harness/modal/journals/results/shards/<round>/`;
- the round's `grades.jsonl` and `trials.jsonl` under `evals/experiments/results/<round>/`;
- the benchmark data in `evals/external/data/`.

`results/modal-round.*` is the replay of the Modal rounds of 2026-12-08: 603 runs and 993 verdicts.

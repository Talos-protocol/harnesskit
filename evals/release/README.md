# Release evals

The go/no-go gate for a HarnessKit release (design doc 23). It does not run whole public
benchmarks: it plucks tasks from them and pays for those alone.
- A **holdout** of 105 never-run tasks decides the release. It is stratified by what predicts
  difficulty.
- A **dev** slice is for iterating between releases. It holds the tasks past runs disagreed on,
  plus a few that every run solved.

| File | What it is |
|---|---|
| `pluck.py` → `suite.json` | Deterministic task selection, using salt `hk-release-1` |
| `criteria.json` | The release criteria, fixed before the run |
| `gate.py` | Tier A (offline) and tier B (release runs) → GO, NO-GO or INCOMPLETE |
| `engine_loc.py` | The context engine's localization, with no model, on the triage tasks |
| `../../ts/src/evals/release/sanity.ts` | The oracle passes and the empty answer fails, on every plucked task |
| `test_release.py` | Tests for plucking and the gate's statistics |
| `../experiments/release-1-*-modal.json` | The four pre-registered release runs |

```bash
python3 -I evals/release/pluck.py --check          # the suite is current
node ts/src/evals/release/sanity.ts                 # grader sanity
python3 evals/release/engine_loc.py --slice both --out evals/release/results/engine-loc.json
python3 evals/release/gate.py --out evals/release/results/gate     # exit 0 GO, 3 NO-GO, 4 INCOMPLETE
python3 evals/release/gate.py --skip-components --map research=lift-musique-ans-adaptive-modal   # dry run on an old round
```

After a release run, the holdout is spent. Re-pluck with a new salt before the next release.

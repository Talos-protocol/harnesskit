# The feedback-loop ladder, gate-backed

Read in step 4 when rung 1 cannot reach the bug, or to check a rung is admissible.
Adapted from Matt Pocock's `diagnosing-bugs` ladder. Our addition: each rung must
end in **one command** the repro gate can run unattended from the repo root, in
60 s, writing only under `.harness/capsules/<issue>/`.

| Rung | Command shape | Use when |
|---|---|---|
| 1. Failing test | `node --test .harness/capsules/42/repro.test.mjs`, `python -m pytest -q .harness/capsules/42/test_repro.py` | The entry point is importable |
| 2. CLI with fixture | `./bin/tool convert .harness/capsules/42/input.csv` | The bug is reachable from a CLI |
| 3. Replay | `node .harness/capsules/42/replay.mjs` reading `payload.json` from the issue or a log | You have a captured request, event or log line |
| 4. Throwaway harness | `node .harness/capsules/42/harness.mjs`: real module, stubbed I/O | Setup of the real system is too slow or needs services |
| 5. Fuzz / property | a seeded loop over generated inputs, exit 1 on the first input showing the symptom | "Sometimes wrong output" |
| 6. Differential | run old and new versions on one input, `diff`, exit 1 on difference | A regression between two known versions |
| 7. Bisection | `git bisect run sh .harness/capsules/42/check.sh` (then submit `check.sh` itself) | Known good and bad commits |

Admissibility, because the gate runs the command itself:

| Shape | In the gate | Instead |
|---|---|---|
| `curl` against a dev server you started by hand | No server exists in the gate run | Start the server inside the command (`sh run.sh` that boots, curls, stops) or drop to rung 4 |
| Headless browser | Only if the browser is installed in the sandbox | Drive the component's logic at rung 4; note the UI-only part |
| Human in the loop | The gate is unattended | Submit `reproduced: false` and ask for a captured artifact |
| Network calls | Not guaranteed | Record the response into the capsule and replay it (rung 3) |
| Real user data | Never | Synthesise data with the same shape |

The command should *assert the symptom*: exit non-zero because the reporter's
failure happened, with the reporter's message in the output. A script that
`exit 1`s unconditionally is red but proves nothing; the signature check and the
minimisation step exist to catch it.

Proposed stricter checks (not yet in the gate): `repro.symptom-match` also
requires the signature to occur in the issue text, and `repro.green-on-fix`
re-runs the capsule after the coding agent's fix and expects exit 0.

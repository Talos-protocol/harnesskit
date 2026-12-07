# Proof bars per harness

Read in step 6 when writing the report for a harness other than coding, or when
unsure what counts as evidence. A proxy (it compiles, the agent said so, an older
run passed) never counts.

| Harness | Evidence that counts | Where it comes from |
|---|---|---|
| coding | Spec command fails before (gate `spec`) and passes after; full suite and lint exit 0 when they passed at baseline (gate `implementation`); protected tests unchanged (`integrity.protected_files`); `test:` then `fix:` commits | `hk_status.gates`, `case.spec`, `case.result.commits` |
| triage | Capsule `.harness/capsules/<issue>/repro.sh` exits non-zero 3/3 with the expected signature (`repro`); every impact number resolves to a recorded query field (`grounding`) | `case.repro`, `case.grounding`, `case.decision` |
| research | Every claim's quotes found verbatim in the server-fetched source (`research.quotes`); every factual paragraph carries a known `[cN]` marker (`citations`) | `case.claims`, `case.citation` |
| multi | Each task's files inside its `area` and its acceptance command exit 0 in its worktree; merge plus task and global acceptance exit 0 on the integration branch (`merge`); final global acceptance exit 0 | `case.runs`, `case.merged`, `case.final` |

Wording: `verified` or `done` only with `state: succeeded`. With `failed`, quote
`reason`. With work outside a run, say which checks you ran and which you did not.

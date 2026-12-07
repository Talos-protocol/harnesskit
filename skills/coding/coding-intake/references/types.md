# Task type: the path it takes

Read in step 2 when the type is unclear.

| Type | Spec | Path after intake | Commit subjects |
|---|---|---|---|
| `bugfix` | Smallest test that fails on today's code | specify, localize, implement | `test: reproduce ...` then `fix: ...` |
| `feature` | Acceptance tests per requirement that fail today (skipped on `fast`) | localize, specify, implement | `feat: ...` |
| `refactor` | Characterization tests that **pass** today and pin behaviour | localize, specify, implement | `refactor: ...` |
| `other` | None | localize, implement | `chore: ...` |

Tie-breakers:

- "Make X faster" with a measurable target is a `feature`; without one, `other`
  with the target as an assumption.
- "Clean up X" that changes behaviour anywhere is not a `refactor`.
- A failing CI job caused by a code defect is a `bugfix`; by config, `other`.

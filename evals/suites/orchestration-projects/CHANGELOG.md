# orchestration-projects changelog

Task additions, removals or hidden-test changes invalidate comparisons across versions.

## 0.1.0 — 2026-12-07

Initial suite: 6 small multi-file goals. The supervisor plans a task DAG; child Coding Agents (standard profile) work in their own worktrees; the merge queue runs each task's acceptance command plus the global acceptance on the integration branch. Graded by hidden node:test suites against a `git archive` of the integration branch (`exec` grader).

| Task | Split | DAG shape |
|---|---|---|
| multiply-square | dev | chain of 2 |
| money-format | dev | bugfix then dependent feature |
| title-case | test | chain of 2 |
| env-config | test | 2 independent tasks |
| calculator | test | 2 independent tasks joined by a third |
| post-routes | test | chain of 2 plus an independent task |

Sanity at release: oracle 6/6, null 0/6 (the null supervisor submits an empty DAG, which `validateDag` accepts; see the `multi.validate_dag` component eval).

Not built: cost relative to the single-agent baseline (design doc 06 §2), parallel execution with area leases.

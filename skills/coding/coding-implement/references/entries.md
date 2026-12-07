# The three ways into implement

Read in step 1 when the brief is not a first entry.

| Entry | Brief contains | What to submit |
|---|---|---|
| First | Task, intake, localization, spec command ("currently exit 1 on unchanged code. Make it pass.") | Summary of the change |
| After review | "Independent review found blocking issues", numbered `[location] evidence` with options | Per issue: `1. fixed in src/x.ts:40 (option a)` or `2. not a defect: <evidence>` |
| After a hook rejection | "the repository's git hooks (pre-commit, ...) rejected the commit", hook output | Summary of the fix to what the hook reported |

Each entry restarts attempts at 1; `case.implementation.attempts` counts across
entries. Review rounds are capped (1 on `standard`, 2 on `elite`): blocking
issues left after the last round fail the run, so fix or rebut every one.

Bypass routes the guards deny (and the hook backstop sees): `--no-verify`,
`-c core.hooksPath=...`, `git config core.hooksPath`, hook-skipping variables
(`HUSKY`, `SKIP`, `SKIP_*`, `LEFTHOOK*`, `NO_VERIFY`, `GIT_CONFIG_*`), writes
inside `.git/`, `git push`, `git rebase`/`filter-branch`, `git reset --hard`.
To undo your own edit, use `git checkout -- <file>` or `git restore <file>`.

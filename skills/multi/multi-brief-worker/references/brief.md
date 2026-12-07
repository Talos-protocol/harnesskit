# Worker brief template

Read in step 2. The harness's own child brief (embedded mode) has the first four
lines; the rest is what makes a host sub-agent succeed on the first attempt.

```text
[task:<id> attempt:<n>] <objective: one outcome, in the user's terms>

Acceptance: `<acceptance_command>` must pass.
You may only change: <area globs>.
Do not modify: <do_not_modify globs, or "(nothing listed)">.

Context you cannot find yourself:
- Built by <dependency id> (merged): <interface: name, signature, path>.
- Conventions: <test framework and location, naming, error style> (from <file>).
- Why: <one line on what this slice enables>.

Budget: <attempts left>, <profile>; stop and report when the acceptance passes.
On a retry: last attempt failed with: <verbatim failure, trimmed>.
Return: nothing but a committed change; the harness checks the diff and the acceptance.
```

Mechanical tasks (cheaper model): spell out exact before/after names and the file
list; leave nothing to judgement.

Poteto's `codex` rule applies: list do-not-modify paths explicitly, because
"clean up" is read broadly.

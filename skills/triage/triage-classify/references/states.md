# Category and state roles

Read in step 2. After Matt Pocock's `triage` skill: exactly one category role and
one state role per issue.

| State | Use when | Next owner |
|---|---|---|
| `needs-triage` | A maintainer must evaluate; low severity confidence lands here | Maintainer |
| `needs-info` | The report lacks something only the reporter has | Reporter |
| `ready-for-agent` | Reproduced, top root cause at 0.7+ with a location; fully specified | Coding agent (the capsule is its spec) |
| `ready-for-human` | Actionable but needs judgement, access, design or manual testing | Engineer |
| `wontfix` | Rejected, a repeat of a rejected request, or already implemented | Nobody |

`needs-info` rationale: list what is established, then specific questions
("Which browser version?", "Does it happen with an empty sheet?"). A question a
reporter cannot answer precisely is not specific enough.

`ready-for-human` rationale: say why it cannot be delegated.

The comment code posts starts with an AI disclosure line and links the capsule
(`harnesskit repro run .harness/capsules/<issue>`) when one exists.

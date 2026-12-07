# Same mechanism: examples and routing

Read in step 3 when a verdict is not obvious.

| New issue | Candidate | Verdict | Why |
|---|---|---|---|
| `TypeError: cannot read 'length' of undefined at flushRows (export.ts:88)` on an empty sheet | Same frame and template, reported on a sheet with only headers | `same_root_cause` | Same top frame and template |
| Export 10x slower since v4.2 | Export crashes on empty sheet | `related` | Same component, different failure |
| 502s on `/api/upload` from 14:05 | 502s on `/api/upload` from 14:05, filed by another team | `same_root_cause` | Same onset and template |
| Login fails with SSO | Login button misaligned on mobile | `different` | Shared word only |
| "Add XML export" | #9 "XML export please" (wontfix) | `same_root_cause` | Repeat of a rejected request |

What happens after you submit (code, not you):

| Condition | Result |
|---|---|
| A `same_root_cause` verdict with evidence, score >= 0.9 | Labelled duplicate, state `wontfix` |
| Same, score below 0.9 | `possible-duplicate`, state `needs-triage` for a human |
| Same, candidate is `wontfix` | Category `enhancement`, state `wontfix` |
| No such verdict | The run continues to reproduce (or the next phase for the profile) |

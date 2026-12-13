# HarnessKit starter skills

Skills for the engine's presets, written for its tools. `harnesskit init --starter-skills` copies
them into a project's `.harness/skills/`, where the project owns and edits them.

| Skill | Harness | For |
|---|---|---|
| `reproduce-before-fixing` | solve | Reproduce a reported bug with a failing test before changing code. |
| `smallest-change` | solve | Keep a code change to what the task asks for. |
| `localize-from-a-report` | locate | Find the files a bug report or issue is about without changing anything. |
| `multi-hop-questions` | answer | Answer questions that chain several facts across documents. |
| `check-your-totals` | analyze | Get aggregates over CSV or SQLite data right: filters, units, duplicates and joins. |
| `split-into-tasks` | plan | Split a larger change into tasks several agents can do at the same time. |
| `working-with-other-agents` | shared | Coordinate with other agents working in the same project through the shared memory and the board. |
| `verify-before-submit` | shared | Check a result against the task before submitting it. |
| `writing-skills` | shared | Write or improve a skill for this project. |
| `building-kits` | shared | Build a kit for someone's own kind of work: interview, write, prove with `kit check`. |

How skills work in HarnessKit: the engine ranks a project's skills against each task (their
`description`, weighted by how runs that saw them ended), puts the best few in the run's first
message, and keeps the rest readable with `skill_read`. `harnesskit sync` compiles them into
each connected agent's own skills folder. `harnesskit skills lint` checks them;
`harnesskit skills report` shows their outcomes.

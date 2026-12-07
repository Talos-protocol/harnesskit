# What we adopted, and where we go further

Read when you need the reason behind a rule in `SKILL.md`, or when a rule seems
to conflict with a public skill you know.

## Matt Pocock, `mattpocock/skills`

From `productivity/writing-for-agents` and its `SKILL-MECHANICS.md`:

| Idea | How we use it |
|---|---|
| **Context pointer**: the wording, not the target, decides when material is reached | Descriptions front-load the trigger; every `references/` pointer states its condition |
| **Two loads**: context load (always-loaded tokens) vs cognitive load (the human as index) | Descriptions stay short; one skill per phase so the runtime, not the human, picks the skill (`pack.forPhase`) |
| **Information hierarchy**: in-file step, in-file reference, disclosed reference | Bodies are steps; branch-only material sits in `references/` |
| **Completion criteria**: clarity (done vs not done) and demand (how much it requires) | Every step ends in `Done when:`; we make it a gate verdict where one exists |
| **Leading words** (_tight_, _red_) | Shared vocabulary across packs: _red_, _tight_, _verbatim_, _load-bearing_, _vertical slice_, _evidence_ |
| **Positive phrasing**: negation primes the banned behaviour | Prohibitions only for guardrails, paired with the target |
| **Pruning**: single source of truth, environment as source, relevance, no-ops | Step 7 and `references/pruning.md` |

From `engineering/diagnosing-bugs`: the feedback-loop ladder, "one command, already
run, red-capable, deterministic, fast, agent-runnable", minimise until every element
is load-bearing, 3-5 falsifiable hypotheses, tagged debug logs. From `tdd`: seams,
tautological tests, vertical slices. From `triage`: one category and one state
role, AI disclosure, `needs-info` with specific questions.

## Lauren Tan (poteto)

| Source | Idea | How we use it |
|---|---|---|
| `brainmaxxing` `encode-lessons-in-structure` | An instruction repeated twice should become a check | Steps end on gates the server runs; the skill only names them |
| `brainmaxxing` `prove-it-works` | Trust artifacts, not self-reports | Gates re-derive results (test re-runs, server-side quote fetch, git diff scope) |
| `brainmaxxing` `guard-the-context-window` | Every token earns its place | 150-line bodies, disclosed reference, `status-recovery` after compaction |
| `brainmaxxing` `fix-root-causes` | Suspect state before code | Triage root-cause ordering |
| `brainmaxxing` `never-block-on-the-human` | Proceed on reversible work, record assumptions | Intake records `assumptions`; questions only for irreversible actions |
| `verification-skill-example` | Fixed four questions per feature file; scoped, sweepable, maintained as code | Every skill has the same skeleton: steps, `Done when:`, recovery table, evals |

## Uber engineering (lessons from agent skills at scale)

| Lesson | How we use it |
|---|---|
| Give the agent what it cannot find itself | Each skill states the gate's exact rule (3 runs, substring match, JSON pointer), which no repo file reveals |
| Extra words can reduce performance | Ablation per section; pruning step |
| Numbered steps, one objective each, a concrete command or tool call, a result check | Step format enforced by the structure test |
| Error-recovery tables where "try again" does not count | The test rejects a recovery cell that only says retry |
| Bodies under 150 lines, detail in `references/` | Enforced by the test and the linter |

## Where ours go further

1. **Enforced.** A public skill's "done when" is advice. Ours names the gate the
   MCP server runs on `hk_submit`; the host cannot skip or fake it (doc 15 §6).
2. **Measured.** Each skill ships `evals/cases.jsonl` and `evals/ablation.json`;
   a section that changes no outcome on either model tier is deleted.
3. **Concise by test.** Length, step shape, pointer integrity and recovery tables
   are checked in CI (`ts/test/skill-packs-structure.test.ts`), not by review.
4. **Durable.** `status-recovery` resumes from the journal after the host compacts
   its context; public skills restart from memory.

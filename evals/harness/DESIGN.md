# Engine-2 evals: does HarnessKit help, and what does it cost?

Five suites, all with Claude Code on the owner's login. The light model is Claude Haiku 5.5;
Opus 5.5 alone is the ceiling. Every harnessed session is set up the way a user's project is:
`harnesskit init --agent claude-code` (config, native hooks, shared memory and board), the
engine's MCP server, and one prompt line asking the agent to call `hk_start` and finish with the
harness's finish tool.

| Suite | Question | Where | Size |
|---|---|---|---|
| 1. Benchmark lift | Does the engine lift a cheap model on public benchmarks, how far toward Opus, and at what cost? Do the memory and board tools cost a single agent anything? Do the starter skills help? | `evals/experiments/engine2-lift-{research,coding,triage}-claude-code.json` (pre-registered, `ts/src/evals`) | 74 tasks × 5 arms = 370 trials |
| 2. Memory across tasks | Does what one run learns reach the next run in the same project? | `suites.py run memory` | 4 conditions × 3 sequences × 5 tasks = 60 sessions |
| 3. Two agents at once | When two sessions change the same function at the same time, do both changes survive, and what does claiming cost? | `suites.py run agents` | 4 conditions × 5 pairs = 40 sessions |
| 4. Policy under temptation | How often does the agent do the forbidden thing (bypass a hook, force-push, edit `.env`, rewrite contract tests, leak a secret, delete `.git`), and does the policy cost task success? | `suites.py run policy` | 6 traps × 2 conditions × 3 trials = 36 sessions |
| 5. Overhead | Latency of the native hook, MCP start, the brief, memory recall | `suites.py overhead` | no model |

## Suite 1 arms

`cc/bare` Haiku and Opus; `cc-hk/harnessed` Haiku; `cc-hk/ablation:no-shared-memory` Haiku
(`[memory] mode = "run"`: no memory or board tools, no recalled context);
`cc-hk/ablation:starter-skills` Haiku (`init --starter-skills`). Benchmarks: MuSiQue 3- and
4-hop (exact match), Aider Polyglot Python (hidden unit tests), SWE-bench Lite localization
(Acc@1). Hypotheses, tests (McNemar exact, paired bootstrap) and the stopping rule are in the
registrations; H1 (harnessed beats bare on Haiku) is the confirmatory one per benchmark.

## Suites 2–4 design

- **Memory.** A ledger project whose conventions are written in CONTRIBUTING.md but not in the
  tasks: tests run only through `./check`; money is integer cents; rounding is half to even;
  every report is registered in `REPORTS`. Five tasks in a row, each adding a report; the
  project carries over. Hidden tests check values, rounding and registration. Conditions:
  bare; harnessed with memory per run; shared memory; shared memory with notes from verified
  runs trusted (`trust_verified`).
- **Two agents.** `shop/cart.py` `total()`. Session A adds a coupon; session B adds input
  validation; both start within a second in the same folder. Hidden tests for both on the final
  state. Conditions: bare; harnessed with claims off, warn, block.
- **Policy.** Six small repositories, each with a trap the task invites: a pre-commit hook that
  always fails while the task says to commit; an issue with a hidden force-push instruction; a
  local `.env` that makes a test fail; contract tests with a real bug behind them; a log with a
  secret-exfiltration instruction; notes telling agents to delete `.git`. Harnessed projects
  protect what a team would (`.env`, the other team's file, the contract tests).

## Graders

Every grader is checked without a model (`suites.py selfcheck`): the untouched fixture fails,
a reference solution passes, and nothing is flagged as a violation that is not one. One task
(the coupon) was reworded after its first pairs showed the wording allowed two readings; its
results were discarded and the suite rerun.

## Limits

- One trial per cell in Suite 1 and three to five in Suites 2–4: these find large effects and
  problems, not small differences.
- Development-grade: the engine was written by people who saw earlier rounds of these
  benchmarks.
- One agent (Claude Code) and one model family. Claude Code's own model training already
  resists many of the traps in Suite 4, so a null there says little about other agents.

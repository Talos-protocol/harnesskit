# 15 — Harness Kernel: the harness is the product

Status: **Implemented (TypeScript)** for the kernel, the embedded driver and the Coding Agent recipe. The service driver's transports (MCP, HTTP) are not built; the session API they will call is. · Layers: L3 Runtime, L5 Durable execution, L9 Integrations · Owns: `ts/src/kernel/`, `ts/src/recipes/` · Depends on: 02, 05, 10, 12, 14 · Decision: ADR-016 (00 §6) · Registry item: `kernel`

HarnessKit started as four self-contained agents (coding, triage, research, multi). Each one owned its loop, its journal handling, its gates and its guards, and each one wired them together by hand. ADR-016 splits that into three parts:

- **The harness** is everything around an agent's decisions: phases and the state machine between them, the tools of each phase, guards (pre-tool policy), gates (verification before a phase completes), submission schemas, budgets, the durable journal, the sandbox and environment fingerprint, redaction, the case file and telemetry. This is the product, and it lives in the **kernel**.
- **The agent** is the decision loop. It plugs in through a **driver**:
  1. *embedded*: our loop (`runtime/loop.ts`) with a model adapter. This is today's behaviour.
  2. *service*: an external agent (Claude Code, Codex, Cursor, a custom agent) drives the same harness over MCP or HTTP. The transport is a later wave. The `HarnessSession` API below is what it will call, and it is tested directly today.
  3. *SDK middleware* and *wrap*: later (§10).
- **Recipes** are harnesses written only against the public kernel API. The Coding Agent is the first (`recipes/coding/`). Triage, research and multi follow (§8).

This document is the brief for writing and porting recipes. §3 is the API reference, §5 the durability model, §6 the guarantees per driver, §7 how to write a recipe, and §8 the porting instructions.

---

## 1. Layout

```
ts/src/kernel/
  index.ts               public API: everything a recipe imports
  harness.ts             defineHarness, spec types, SessionContext
  session.ts             HarnessSession: open, read API, service API, driver API
  schema.ts              validatePayload (submission schemas)
  drivers/embedded.ts    runEmbedded: our model loop drives a session
ts/src/recipes/coding/
  index.ts               codingHarness = defineHarness(…), runCodingAgent, guards
  bootstrap.ts           command detection, repo map, test-path rule
  prompts.ts             phase prompts
ts/src/harnesses/coding/index.ts   re-exports the recipe (stable import path)
ts/src/harnesses/common.ts         shared building blocks (guards, backstop, CaseFile, runPhase); the kernel re-exports them
```

Recipes import from `kernel/index.ts`, plus tools (`tools/code.ts`), the sandbox and core types. They never import `durable/` or `runtime/loop.ts`.

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Harness** | A `defineHarness(spec)` value: the phase graph and everything attached to it. |
| **Recipe** | A module that defines a harness plus a convenience entry point (`runCodingAgent`). |
| **Session** | One run of one harness over one workspace (`HarnessSession`). Its state is the fold of its journal. |
| **Agent phase** | A phase an agent works in. It has tools, guards and a submit schema, and ends when a submission passes its gates. |
| **Code phase** | A deterministic workflow step (bootstrap, snapshot, commit). No agent involved. |
| **Entry** | One visit to a phase, started by a transition. It carries a *brief* (the first message) and a *label* (its name in the journal). |
| **Attempt** | One try within an entry. A failed gate starts the next attempt with feedback, up to `budgets.maxAttempts`. |
| **Gate** | Verification run on a schema-valid submission. Pass, or fail with feedback. Recorded as `verify.result`. |
| **Guard** | Pre-tool policy, checked before a tool call runs. A guard can deny the call with a message. |
| **Integrity check** | An on-demand backstop (`session.verify()`), e.g. "protected files unchanged since the snapshot". |
| **Case file** | Externalized structured state (08 E8). Every `set` is a `case.updated` event. |
| **Recipe state** | Plain in-memory values the hooks share. Never persisted. Rebuilt by replay (§5.5). |
| **Resource** | A live, non-data dependency (issue tracker, source provider, child adapters), passed on every open. |
| **Driver** | What makes the decisions: `embedded` (our loop) or `service` (an external agent's requests). |
| **Request** | A service-mode call (`callTool`, `submit`, `verify`, `finish`) with a client `requestId`. |

## 3. API reference

### 3.1 `defineHarness(spec)`

```ts
function defineHarness<I, C extends Record<string, unknown>, S>(spec: HarnessSpec<I, C, S>): Harness<I, C, S>
```

`I` is the run input. It must be pure, JSON-serializable data, because it is stored in `session.json`. `C` is the case file. `S` is the recipe state. `defineHarness` checks the static parts of the graph and throws on these errors: an unknown `start`, a reserved `"done"` id, an agent phase without a submit schema or without `next`, and a code phase without `run`.

| `HarnessSpec` field | Type | Meaning |
|---|---|---|
| `name`, `version` | `string` | Recorded in `run.started`. Bump `version` whenever the journal sequence changes (§5.6). |
| `defaultProfile?` | `Profile` | `"fast" \| "standard" \| "elite"`. Default `"standard"`. |
| `runId?` | `(input, repo) => string` | Default run id, so that re-running the same input resumes it. Default `<name>-<hash(input, repo)>`. |
| `case` | `(input, profile) => C` | The initial case file. |
| `state` | `(input) => S` | The initial recipe state. |
| `manifest?` | `(s) => Record<string, unknown>` | Extra `run.started` fields: hashes and settings, never secrets. |
| `setup?` | `(s) => void \| Promise` | Runs before the first phase, e.g. bootstrap. Side effects go through `s.step`. |
| `start` | `Next \| (s) => Next` | The first transition. |
| `phases` | `Record<string, AgentPhase \| CodePhase>` | The graph. Ids are static; per-item entries use labels. |
| `guards?` | `Guard[]` | Applied in every phase, before the phase's own guards. |
| `integrity?` | `IntegrityCheck[]` | The checks `session.verify()` runs. |
| `teardown?` | `(s, { outcome, reason? }) => Record \| void` | Runs when the run ends (`success`, `failed` or `abandoned`). The fields it returns are added to `run.finished`. |

**Agent phase** (`AgentPhase<I, C, S, P>`; `P` is the payload type):

| Field | Meaning |
|---|---|
| `instructions` | System prompt (`string \| (s) => string`). The embedded driver prefixes it with `[phase:<label>]`. |
| `brief?` | `(s) => string`: the first message of an entry, unless the transition supplied one. Either one must exist. |
| `role?` | The embedded driver's model role (`"main"` by default, e.g. `"reviewer"`, `"worker"`). |
| `tools?` | `(s) => Tool[]`: a factory, called once per session and phase. Tools may close over `s.state`. |
| `guards?` | `Guard[]`: this phase's pre-tool policy. |
| `submit` | `{ name, description, schema: { properties, required? }, validate?(p) }`. The schema is an object schema; `additionalProperties: false` is added. |
| `gates?` | `Gate[]`: run in order on a valid submission; the first failure ends the attempt. |
| `budgets` | `{ maxSteps, maxOutputTokens?, maxAttempts? }`, or `(profile, s) => Budgets`. `maxAttempts` defaults to 1. |
| `exhausted?` | `(s) => string`: the failure message when every attempt failed. It may also record to the case file. |
| `accept?` | `(s, payload)`: record the accepted output (case file, state). Runs after every gate has passed. |
| `next` | `(s, payload) => Next`: route. Throw `PhaseFailed(phase, message)` to fail the run. |

**Code phase**: `{ kind: "code", run: (s) => Next | Promise<Next> }`.

**Transitions**: `type Next = string | { to: string; brief?: string; label?: string }`, or the constant `DONE` (run succeeded). `brief` overrides the phase's brief for this entry. `label` names the entry in the journal and in the `[phase:…]` tag. Use it for phases entered once per item (`research.w1.q2`, `supervise.t3.2`); it defaults to the id. Entering the phase you are in starts a new entry: attempts restart at 1.

**Guards**: `type Guard = (call: ToolCallPart, s) => { deny?: string } | Promise<…>`. The first denial wins. A denial becomes the tool result `Denied: <message>` (is_error), and the tool does not run.

**Gates**:

```ts
type Gate = { id: string; check: (s, payload) => Promise<GateResult> };
type GateResult = { pass: true; evidence?: Record<string, unknown> } | { pass: false; feedback: string; evidence?: Record<string, unknown> };
```

The kernel journals `verify.result { phase: <label>, gate: id, pass, ...evidence }`. On failure with attempts left, `feedback` goes back to the agent and a new attempt starts (`phase.started` again). When the attempts are used up, the run fails with `PhaseFailed(label, exhausted(s))`.

**Integrity checks**: `{ id, check: (s) => Promise<{ ok, details? }> }`. Each check is journaled as `verify.result { gate: "integrity.<id>", pass, ...details }`.

### 3.2 `SessionContext` (`s`, what every hook receives)

| Member | Meaning |
|---|---|
| `harness`, `runId`, `runDir`, `input`, `profile`, `driver` | Run identity and settings. |
| `sandbox`, `redact` | Where commands run; secret redaction for anything that reaches the agent, the journal or the case file. Tool output is already redacted. |
| `resource<T>(name)` | A live resource passed to `open({ resources })`. Throws if missing. |
| `resumed` | True when this process resumed a run that already had events. |
| `case` | `CaseFile<C>`: `case.data`, and `case.set(field, value)`, which journals `case.updated` and writes `case.json`. |
| `state` | Recipe state `S`. Mutate it freely; replay rebuilds it. |
| `phase`, `label`, `attempt` | The current phase id, the entry label and the attempt (1-based). |
| `toolCalls` | The current entry's tool calls with their redacted results, including the submission. In embedded mode it is complete when gates, `accept` and `next` run. |
| `step(name, input, fn, { effect, reconcile? })` | A journaled side effect (DurableContext activity). It runs once; its result is recorded and replayed. `fn(key)` receives the idempotency key. |
| `verdict(gate, pass, evidence?, phase?)` | Record a verdict the kernel does not record itself: a check in a code phase, or a *soft* gate in `accept` whose failure is a finding rather than a retry. Gates declared on an agent phase are recorded automatically. |
| `event(type, data)` | Journal a domain event: `approval.requested`, `approval.resolved`, `agent.delegated`, `agent.returned`, `memory.read`, `memory.write`, `budget.warning` or `error`. Lifecycle events belong to the kernel. |

### 3.3 `HarnessSession`

```ts
class HarnessSession<I, C, S> {
  static open(harness, opts: OpenOptions<I>): Promise<HarnessSession<I, C, S>>;

  // read API
  currentPhase(): PhaseView | null;
  toolsFor(phase?: string): ToolSpec[];
  status(): SessionStatus<C>;
  events(): Event[];
  outcome(): SessionOutcome;
  readonly active: boolean;

  // service API (driver "service"): idempotent, journaled requests
  callTool(name: string, input: unknown, opts: { requestId: string }): Promise<ToolResult>;
  submit(payload: unknown, opts: { requestId: string }): Promise<SubmitResult>;
  verify(opts?: { requestId?: string }): Promise<VerifyReport>;
  finish(opts?: { requestId?: string; reason?: string }): Promise<SessionOutcome>;

  // driver API (driver "embedded"; recipes never call these)
  readonly context: DurableContext;
  tools(phase?: string): Tool[];
  submitTool(phase?: string): Tool;
  guard(call: ToolCallPart): Promise<GuardDecision>;
  settle(attempt: { outcome: string; steps: number; payload?: unknown; messages?: Message[] }): Promise<SubmitResult>;
}
```

`OpenOptions<I>`:

| Option | Meaning |
|---|---|
| `repo` | Workspace root. |
| `input?` | Required for a new run. On resume it may be omitted; it is read from `session.json`. |
| `runId?` | Default: `spec.runId(input, repo)`. |
| `profile?` | Default: the saved profile, else `spec.defaultProfile`, else `"standard"`. Reopening with a different profile throws. |
| `driver?` | `"service"` (default) or `"embedded"`. Recorded in `run.started`. Reopening with a different driver throws. |
| `sandbox?` | Default `new LocalSandbox(repo)`. |
| `redaction?` | `Redactor \| false`. Default `createRedactor()` over the host environment. |
| `manifest?` | Driver metadata for `run.started` (the embedded driver passes `{ models }`). |
| `resources?` | Live objects (not persisted). Pass them on every open. |
| `runDir?` | Default `<repo>/.harness/runs/<runId>`. |
| `crashAfterAppends?` | Crash injection (tests, evals). |

What `open` does: it writes `session.json` (new runs only) and records `env.json` with `recordRunEnv`. It then journals `run.started { harness, version, profile, ...manifest, driver, sandbox, env_hash }`, runs `setup`, follows `start` through any code phases, and journals `phase.started` for the first agent phase. In service mode it then re-dispatches every recorded request (§5.3). On resume, all of this replays from the journal and appends nothing new, unless a request was interrupted.

Result types:

```ts
type PhaseView = { id; label; attempt; role; instructions; brief; feedback?; tools: ToolSpec[]; submit: { name; description; input_schema }; budgets };
type ToolResult = { content: string; is_error: boolean };
type SubmitResult =
  | { status: "accepted"; phase; next: string | null; state }   // gates passed; next = new label, null when the run ended
  | { status: "rejected"; phase; attempt; feedback }            // schema/validator rejected; same attempt continues
  | { status: "feedback"; phase; attempt; feedback }            // a gate failed; attempt `attempt` has started
  | { status: "failed"; phase; reason };                        // the run failed
type VerifyReport = { ok: boolean; checks: { id; ok; details? }[] };
type SessionOutcome = { state: "active" | "succeeded" | "failed" | "abandoned" | "suspended"; reason?; data? };
```

`finish()` on an active run ends it as `abandoned` (teardown runs, then `run.finished`). On an ended run it returns the outcome and appends nothing. When the run is over, `callTool` and `submit` answer `No active phase: the run is <state>` without journaling. `verify` stays available.

Errors: `Crash` (simulated process death) propagates. `UnknownOutcome` (12 §4) marks the session `suspended` and propagates. `RequestConflict` is thrown when a `requestId` is reused for a different request.

### 3.4 The embedded driver

```ts
function runEmbedded(session: HarnessSession, opts: {
  roles: { main: ModelRole } & Record<string, ModelRole>;   // ModelRole = { model, adapter, effort? }
  maxOutputTokens?: number;                                // default 16 000
}): Promise<SessionOutcome>
```

For each agent phase, `runEmbedded` runs `runPhaseLoop` (the loop part of `runPhase`) with:

- the phase's label;
- the role's model and adapter;
- `[phase:<label>]\n<instructions>` as the system prompt;
- the brief as the first message;
- the phase's tools and the submit tool;
- `hooks.beforeTool = session.guard`;
- the session's redactor.

It then calls `session.settle(...)`. A `feedback` result continues the same conversation with `withFeedback(loop, feedback)`, exactly as the pre-kernel harnesses did.

### 3.5 Example

```ts
import { defineHarness, DONE, HarnessSession, runEmbedded } from "../../kernel/index.ts";

type Input = { topic: string };
type Case = { topic: string; title?: string };

export const notes = defineHarness<Input, Case, { drafts: number }>({
  name: "notes",
  version: "1.0.0",
  case: (input) => ({ topic: input.topic }),
  state: () => ({ drafts: 0 }),
  start: "draft",
  phases: {
    draft: {
      instructions: "Write a note.",
      brief: (s) => `Topic: ${s.input.topic}`,
      tools: (s) => [noteWriteTool(s.sandbox)],
      guards: [(call) => (String((call.input as any).path).endsWith(".md") ? {} : { deny: "notes are .md files" })],
      submit: { name: "submit_note", description: "Submit the note.", schema: { properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title", "body"] } },
      gates: [{ id: "length", check: async (s, p) => (p.body.length >= 10 ? { pass: true } : { pass: false, feedback: "Too short." }) }],
      budgets: (profile) => ({ maxSteps: profile === "fast" ? 3 : 6, maxAttempts: 2 }),
      accept: (s, p) => s.case.set("title", p.title),
      next: () => "publish",
    },
    publish: {
      kind: "code",
      async run(s) {
        await s.step("publish.write", { title: s.case.data.title }, async () => s.sandbox.writeText("PUBLISHED", s.case.data.title!), { effect: "sandbox" });
        return DONE;
      },
    },
  },
});

// Embedded: our loop decides.
const a = await HarnessSession.open(notes, { repo, input: { topic: "kernels" }, driver: "embedded" });
await runEmbedded(a, { roles: { main: { model: "anthropic:claude-sonnet-5-5", adapter } } });

// Service: an external agent decides. Every call carries its own request id.
const b = await HarnessSession.open(notes, { repo, input: { topic: "kernels" } });
b.currentPhase();                                    // { id: "draft", brief: "Topic: kernels", tools, submit, … }
await b.callTool("note_write", { path: "a.md", text: "…" }, { requestId: "r1" });
await b.submit({ title: "Hi", body: "a long enough body" }, { requestId: "r2" });   // → accepted, run succeeded
```

The full version is in `ts/test/kernel.test.ts`, and `ts/test/kernel-service.test.ts` drives the coding recipe as an external agent.

## 4. Lifecycle and the events it writes

| Moment | Events (in order) |
|---|---|
| open (new run) | `run.started`; setup's activities and `case.updated`; code phases' activities; `phase.started { phase: label }` |
| tool call (either driver) | `tool.call`, guard / input check, `activity.started` + `activity.completed` (`tool:<name>`, the tool's effect class, output redacted inside), `tool.result` (truncated) |
| model step (embedded) | `step.started`, `model.request`, `activity.*` (`model.call`, effect pure), `model.response` |
| request (service) | `signal.received { signal: "session.request", request_id, op, args }`, then the events of that operation |
| submission | the submit tool's `tool.call` … `tool.result`; then `phase.finished { phase, outcome, steps }` |
| gates | each gate's own activities, then `verify.result { phase, gate, pass, …evidence }` |
| gate failed, attempts left | `phase.started { phase }` (a new attempt) |
| gates passed | `accept` (usually `case.updated`), `next`, code phases, then `phase.started` for the next entry or the end |
| run end | teardown's `case.updated`, then `run.finished { outcome, reason?, …teardown fields }` |
| verify | `verify.result { gate: "integrity.<id>" }` per check (in service mode, after its `signal.received`) |

All of these are existing `harnesskit/0.1` event types. The kernel adds none, so every tool that reads journals (`harnesskit runs`, the renderer, the evals) reads kernel runs unchanged.

## 5. Durability model

### 5.1 One journal, one mechanism

Both drivers use the same journal (`journal.jsonl`, fsync'd JSONL, 12 §2) and the same mechanism: **deterministic re-execution over the journal**. The DurableContext compares every emitted event with the journal at the same position (positional replay, 12 §1). An activity whose completion is recorded returns its recorded result instead of running. The two drivers differ only in where the *inputs* to the deterministic code come from:

| | Embedded | Service |
|---|---|---|
| What decides | Our model loop | An external agent |
| Inputs | Model responses, journaled as `model.call` activities | Requests, journaled first as `signal.received { signal: "session.request" }` commands |
| Resume | Run the driver again from the top: every model call and tool call replays | `open()` folds the journal: it re-dispatches each recorded command, in order, through the same code |
| Idempotency | Positional: the n-th call is the n-th call | By `requestId`: a known id returns the recorded response; a new id is a new command |

The state of a session (current phase, attempt, case file, recipe state, gate history, the response to every request) is therefore always a pure function of its journal. In service mode the session is **event-sourced**: the commands are in the journal, the handlers are deterministic, and their side effects are activities.

### 5.2 Embedded mode

The embedded driver behaves exactly like the pre-kernel `runPhase` + `withFeedback` code: the same requests to the model, the same tool calls, the same activity inputs. Crash at any append, rerun, and the run replays to the crash point without re-calling the model (12 §11). The `durable.crash_resume` eval checks this at every journal position and after every side effect.

### 5.3 Service mode

- **Commands first.** `callTool`, `submit`, `verify` and `finish` each journal their command (`request_id`, `op`, `args`) before doing anything. Requests are serialized per session (a queue), so the journal is one linear history.
- **Responses are recorded, not stored.** The response to a request is what its handler returns. It is deterministic given the journal, so the fold reproduces it, and the session caches it by `requestId`. A retry with the same id returns it without executing anything and without appending. The test checks that the command ran once and that the journal length is unchanged.
- **Conflicts.** Reusing a `requestId` for a different `op`/`args` (compared by canonical hash) throws `RequestConflict`.
- **Kill and reopen.** `HarnessSession.open(harness, { repo, runId })` needs no input: `session.json` has it. Reopening re-runs `run.started`/setup in replay mode, then re-dispatches each recorded command. No events are appended and `status()` is identical.
- **Interrupted requests.** If the process died inside a request, the last command's events stop short. During the fold, replay reaches the end of the journal mid-request and continues live, so the request completes during `open()`. Activities that completed are not repeated; an activity that started but did not complete re-runs, or is reconciled (§5.4). The client's retry with the same id then gets the response. `ts/test/kernel.test.ts` crashes a service session at every journal position and checks that a retrying client sees exactly the responses, journal and files of the uncrashed run.
- **Inputs from outside the journal.** The external agent's own edits (its edit and shell tools) are not in the journal; they are in the work tree. Gates and integrity checks look at the work tree, and their results are journaled. So a replayed gate returns its recorded verdict; it is not re-evaluated against today's tree.

### 5.4 External effects

These are unchanged from doc 12 §4 and identical in both modes. A tool's effect class comes from its annotations (`effectOf`). For a `sandbox` effect that started without completing, the activity re-runs. An `idempotent_external` effect re-runs with the same idempotency key (`<run_id>:<activity index>`, passed to `fn`). An `external` effect with `reconcile` is reconciled. An `external` effect without `reconcile` suspends the run with `UnknownOutcome`, and the session reports `suspended`. *Known limit (inherited from DurableContext):* reopening a suspended run fails with `NondeterminismError` until a resolution signal exists (§10).

### 5.5 Rules for recipe authors (replay safety)

1. **Side effects only in `s.step` or in tools.** Anything that touches the world (commands, files, network, the clock, randomness) runs inside `s.step(...)` or a tool's `run`. Code outside those, meaning hooks, `next` and gate verdict logic, must be a pure function of `s.input`, `s.state`, `s.case.data`, step results and payloads.
2. **Recipe state is rebuilt, not saved.** `s.state` is recomputed on resume by re-running the hooks over recorded results. Corollary: **do not mutate `s.state` inside a step's `fn` or a tool's `run`.** Those bodies do not re-run on replay. Return the value from the step and assign it outside (`st.map = await s.step(...)`). The exception is state that is persisted elsewhere: the code tools' read tracker is backed by `views.json`, which is why `trustUnviewed: () => s.resumed` exists.
3. **Step names and inputs are part of the journal.** Changing a step's name or input, or the order of steps, changes the event sequence. That is a new harness `version` (§5.6).
4. **Tool factories run once per session and phase.** Tools may close over `s.state` and `s` (e.g. a read tracker).
5. **Resources are not state.** Pass live objects through `resources` on every open. Anything they return that matters must come through a `step` or a tool, so it is journaled.
6. **Read outcomes, not conversations.** Gates and transitions see the payload and `s.toolCalls` (calls and their results). They never see the model's text, which does not exist in service mode.

### 5.6 Run directory and versioning

`<repo>/.harness/runs/<runId>/` holds:

- `journal.jsonl`: the source of truth;
- `case.json`: the case file;
- `env.json`: the environment fingerprint, whose `env_hash` is in `run.started`;
- `session.json`: harness, version, driver, profile and input;
- recipe files such as `views.json`.

The journal pins `version` in `run.started`. Changing the phase graph, step names or step inputs changes the sequence, and per 12 §9 in-flight runs must finish on the old version. Bump `version` with every such change. The Coding Agent went from 0.1.0 to 0.2.0 in this change (§9).

## 6. Guarantees per driver

| Guarantee | Embedded | Service |
|---|---|---|
| **Phase order** (state machine) | Enforced: the driver only runs the current phase | Enforced: tools and `submit` act on the current phase only; nothing advances without passing its gates |
| **Tools per phase** | The model sees only the phase's tools | Our tools are scoped per phase (out-of-phase calls are denied and journaled). The agent's own tools are not ours to scope |
| **Guards** | Every tool call | Every `callTool`. They do not see the agent's own edit and shell tools (host-native hooks, 14 §3.4, are G2 and not built) |
| **Submission schema** | As `runPhase` always did: the provider presents the schema, the loop checks required fields, then `validate` | Full structural validation (`validatePayload`) plus `validate`; nothing reaches a gate unvalidated |
| **Gates** | In process, on every submission | The same code, server side, on every `submit`. The agent cannot skip or fake them |
| **Integrity backstops** | Inside gates (e.g. the protected-files diff at the implementation gate) | Same, plus `verify()` on demand. These are the real guarantee in service mode |
| **Budgets** | `maxSteps` per attempt and `maxAttempts` per entry are both enforced | `maxAttempts` enforced; `maxSteps` and tokens are advisory (in `PhaseView.budgets`); the host's own limits apply |
| **Redaction** | Tool output (inside the activity), gate output via `s.redact` | Same for our tools and gates. The agent's own tool output never passes through us |
| **Durability** | Positional replay; journaled model calls are never re-billed | Event-sourced commands; idempotent retries; interrupted requests complete on reopen |
| **Reproducibility** (10 §4) | R1: model responses are journaled | R0: the agent's reasoning is not journaled, only its requests and our results. Runs carry `driver: "service"` so they are never mixed with embedded numbers |
| **External effects** | Reconcile / `UnknownOutcome` | Same |
| **Environment** | `env.json` + `env_hash` in `run.started` | Same |
| **Trajectory** | Model calls, tool calls, gates, case updates | Requests, our tool calls, gates, case updates. Not the agent's model calls or its own tool use |

Coding recipe specifics:

| Coding guarantee | Embedded | Service |
|---|---|---|
| Spec first for bugs | Yes (graph: intake → specify → localize → protect → implement) | Yes (same graph) |
| Spec gate: fails twice, deterministically, on unchanged code | Yes | Yes. The agent chooses the spec command in both modes (§10) |
| Tamper layer (a): guards on protected tests, hook bypass, push, history rewrite | Every `code_*` / `shell_run` call | Only calls through `callTool` |
| Tamper layer (b): protected-files diff against the post-spec snapshot, restore before testing | Every implementation gate | Every implementation gate, plus `verify()` |
| Git hooks on the harness's commits; hook failure is gate feedback | Yes | Yes (the commits are made by the harness's code phase) |
| Bug-first commits (`test:` then `fix:`), idempotent by run marker | Yes | Yes |
| Redaction of tool and gate output; `env.json` | Yes | Yes |

## 7. Writing a recipe

The coding recipe (`recipes/coding/index.ts`) is the worked example. The steps:

1. **Draw the graph.** List the stages, and mark each one `agent` (a model or an external agent decides) or `code` (a workflow step). For each agent phase, write down what ends it (the submit schema) and what proves it (its gates). Coding:

   ```
   setup (code)  bootstrap: commands, baseline, repo map, pre-existing tests
   intake ─bugfix→ specify ─→ localize ─→ protect (code) ─→ implement ─→ review (code) ─→ review.<lens>… ─→ finalize (code) ─→ commit (code) ─→ DONE
          └other→ localize ─→ [specify] ─┘                     ↑   blocking issues ───────────────┘                        │
                                                               └────────────────────── hook rejected the commit ──────────────┘
   ```

2. **Types.** `Input` holds pure data: the task and settings that change behaviour. `Case` holds what a human or a grader reads. `State` holds what the hooks share (computed context strings, protected-file sets, counters, the snapshot ref).
3. **Setup and code phases.** Wrap each side effect in `s.step(name, input, fn, { effect })`. Pick the effect honestly: `pure` (read-only), `sandbox` (changes the work tree), `idempotent_external`, or `external` + `reconcile`.
4. **Agent phases.** Write the prompt in `prompts.ts`. The brief is built from state. Tools come from a factory. Guards are pure functions of the call and state. The submit schema should be strict, because service mode enforces it fully. Gates use `s.step` for their evidence and return `evidence` (journaled) and `feedback` (for the agent). Set `maxAttempts` where retries help.
5. **Transitions.** `accept` records and `next` routes. Use `{ to, brief }` when the entry's first message depends on why it was entered (coding's implement: initial, after review, after a hook failure). Use `label` for per-item entries. Throw `PhaseFailed(phase, message)` for terminal failures.
6. **Integrity checks** for everything an external agent could break with its own tools.
7. **Teardown** writes the final case fields and returns the extra `run.finished` fields.
8. **Entry point.** Keep the old public function as a thin wrapper:
   1. map its config to `Input`;
   2. `HarnessSession.open(h, { driver: "embedded", manifest: { models }, sandbox, redaction, crashAfterAppends, resources })`;
   3. `runEmbedded(session, { roles })`;
   4. map the result (catch `Crash` → `crashed`, `UnknownOutcome` → `suspended`).
9. **Tests.**
   - Embedded: drive with `PhaseScriptAdapter` (scripts keyed by label).
   - Service: drive `HarnessSession` directly with request ids, and edit files with `fs` the way a host agent would.
   - Crash/resume: `crashAfterAppends` at every position.
   - Register a durable scenario in `evals/components/durable-scenarios.ts` (coordinate with the evals owner).

## 8. Porting triage, research and multi

Rules for all three:

- **Keep the public entry point** (`runTriageAgent`, `runResearchAgent`, `runMultiAgent`): same signature, same return shape. Keep `ts/src/harnesses/<name>/index.ts` re-exporting the recipe from `ts/src/recipes/<name>/`, and move the helper modules there (as coding moved `prompts.ts` and `bootstrap.ts`). Add the recipe files to the registry item with targets under `<name>/` (the recipe module's target is `<name>/recipe.ts`), add `kernel` to its `registryDependencies`, and update the CLI file-count assertions.
- **Keep every existing test passing unchanged.** Keep `durable.crash_resume` at 100% and the oracle/null sanity runs at 100%/0%.
- **Aim for an equal journal.** Run the old and new code on the same scripted inputs and diff the normalized journals (type + data, ignoring `ts`, activity keys, timings and `env_hash`). Bump the recipe's `version`. Some differences are expected: the kernel's `run.started` always carries `profile`, `driver` and `sandbox`, and today's triage, research and multi omit some of these (multi has no profile). Explain those, and any other difference, in the commit message.
- **Map each piece the same way:**

  | Old code | Kernel |
  |---|---|
  | `ctx.activity(...)` | `s.step(...)` |
  | `kase.set` | `s.case.set` |
  | `ctx.emit("verify.result", …)` after a phase | a gate. In a code phase use `s.verdict` |
  | other `ctx.emit` | `s.event` |
  | `runPhase` + `withFeedback` retry loop | an agent phase with `gates` and `maxAttempts` |
  | `hooks.beforeTool` | phase `guards` |
  | `cfg.models.worker` / `workerAdapter` phases | `role: "worker"` |
  | the `run.finished` payload | `teardown`'s return value |
  | `PhaseFailed` | unchanged |

- **Pass live objects as resources:** trackers, observability providers, source providers, adapters for child runs.

### 8.1 Bug Triage (`harnesses/triage/index.ts`)

- **Input**: `{ issue, policy?, profile settings }`. Resources: `tracker` (IssueTracker), `obs` (observability provider, optional).
- **Manifest**: `models`, `issue_id`, `issue_hash`. `env_hash` comes from the kernel.
- **Setup**: fingerprint and anchors (`case.set("fingerprint")`, `case.set("anchors")`), the `enrich` step, the `dedupe.candidates` step.
- **Phases**:
  - `dedupe`: agent, `role: "worker"`, no tools, `maxSteps: 4`. Entered only when the candidate pool is non-empty and the profile is not fast. The start function routes to `dedupe` or straight on. `accept` sets `case.dedupe`; `next` routes a same-root-cause verdict to the `act` code phase (with the duplicate decision in state) and otherwise to `reproduce` / `observe` / `root_cause` / `classify` by profile. When dedupe is skipped, `case.dedupe` must still be set (with empty verdicts) in the same position as today, before routing.
  - `reproduce`: agent; guards `[onlyCapsule(capsuleDir)]`. The repro check is a *soft* gate: a failed reproduction is a finding (`repro.status: "no"`), not a retry or a run failure. So it is **not** a kernel `Gate`. In `accept`, when `reproduced`, run the `gate.repro` step (three runs), call `s.verdict("repro", ok, { exit_codes: runs }, "reproduce")`, then run the `capsule.write` step on a pass. Set `case.repro` in every branch.
  - `observe`: agent, entered only when triggers fire. Tools are `observabilityTools(obs)`. Today the query log is built from `r.loop.messages`; build it instead from `s.toolCalls` in `accept` (same texts: tool results in order). This is why `toolCalls` exists.
  - `root_cause`: agent, read-only code tools, `maxSteps: 15`. `accept` sets `case.root_cause` (first three).
  - `classify`: agent, no tools, `maxSteps: 3`, `maxAttempts: 3`, gate `grounding` (evidence `{ failures }`). On success `accept` sets `case.grounding = { attempts: s.attempt, failures: [] }`. On exhaustion, `exhausted(s)` sets `case.grounding = { attempts: 3, failures }` (keep the last failures in state) and returns `"decision still contains ungrounded numbers after 3 attempts"`.
  - `act`: code phase. Covers `normalizeDecision`, the `tracker.set_labels` step (`idempotent_external`), the `tracker.comment` step (`external` + `reconcile` via `findComment`), and `s.event("approval.requested", …)` for s0/s1. It sets the `actions` and `pending_approval` case fields, then `DONE`. `teardown` returns `{ state, severity, pending_approval }` on success.
- **Failure path**: today `run.finished { outcome: "failed", reason }` is written without a case update. Keep `teardown` empty for failures.
- **Durable scenario**: `CrashingTracker` keeps working; pass it as the `tracker` resource.

### 8.2 Deep Research (`harnesses/research/index.ts`)

- **Input**: `{ question, profile limits, today? }`. Resources: `sources` (SourceProvider).
- **Manifest**: `models`, `question_hash`. Note that research records its environment from `cfg.workdir`; pass `sandbox: new LocalSandbox(workdir)` and `repo: workdir`.
- **Setup**: `today` = `input.today ?? (await s.step("clock.now", null, async () => new Date().toISOString(), { effect: "pure" })).slice(0, 10)`. This is the same activity `ctx.now()` journals today. Keep it in state.
- **Phases**:
  - `scope`: agent, no tools. `accept` sets `case.scope` (with tier and date).
  - `plan`: agent. `accept` sets `case.plan` and puts the sub-questions in state.
  - `research`: one agent phase, entered once per sub-question per wave with `{ to: "research", label: \`research.w${n}.${sq.id}\`, brief }`. Labels keep the journal and the `PhaseScriptAdapter` script keys unchanged. Tools: `sourceTools(sources, fetched)`. Create a fresh `fetched` map per entry in state *before* the transition, and have the factory read it lazily: the factory runs once per session, so close over `s.state` rather than over a captured map. Budget `maxSteps: limits.calls + 2`. `accept` runs the `claims.verify` step (`pure`) and appends claims in state. `next` routes to the next sub-question; after the last one in a wave it goes to a `wave-end` code phase (sets `case.waves` and `case.claims`), then to `gaps` or to `write`.
  - `gaps`: agent, label `gaps.w${n}`. `accept` sets `case.contradictions` if any. `next` returns to `research` with the next plan, or goes to `write`. A `claims.length === 0` check before `write` throws `PhaseFailed("research", …)`.
  - `write`: agent, `maxSteps: 3`, `maxAttempts: 3`, gate `citations` (evidence `{ problems }`). Today `case.open_questions` is set on *every* attempt, after `verify.result`. Do that inside the gate after computing problems (gates may record). `exhausted` returns `` `citations still invalid: ${problems.join("; ")}` ``. `accept` sets `case.citation`, renders the report and sets `case.report`.
  - `teardown` on success returns `{ claims, cited }`.

### 8.3 Multi-Agent (`harnesses/multi/index.ts`)

- **Input**: `{ goal, maxAttempts?, taskProfile? }`. Resources: the adapters (`adapter`, `taskAdapter`, `workerAdapter`, reviewer adapters) and anything `taskRoute` needs. Models go in the input (they are data) and in the manifest.
- **Setup**: the `setup.integration` step (worktree for the integration branch).
- **Phases**:
  - `decompose`: agent, no tools, `maxSteps: 4`, submit validator `validateDag`. `accept` computes `topoOrder` into state and sets the `tasks` and `global_acceptance` case fields.
  - `tasks`: a code phase that runs the loop over tasks and attempts. For each attempt it emits `s.event("agent.delegated", …)`, runs the `agent.task.<id>.<n>` step (`sandbox`; it calls `runCodingAgent`, so each child is its own kernel session with its own journal, exactly as now), emits `s.event("agent.returned", …)`, and runs the merge step. Record the merge verdict with `s.verdict("merge", pass, { task, exit_code }, "merge")`. Today's event has no `gate` field; this adds `gate: "merge"`, so explain it in the commit. When a task needs a supervisor decision, the code phase returns `{ to: "supervise", label: \`supervise.${task.id}.${attempt}\`, brief }`. The loop position (task index, attempt, objective) lives in state, so `supervise.next` returns to `tasks`, which resumes the loop from state.
  - `supervise`: agent, no tools, `maxSteps: 3`. `accept` appends to the supervisor log (`case.supervisor_log`) and to the dropped list.
  - `accept`: a code phase that runs the `accept` step, sets `case.final`, and returns `DONE` on success. On failure it throws `PhaseFailed("accept", reason)`. Today the failure `run.finished` has `{ merged, dropped }` and no reason. With the kernel it gains `reason`, and `teardown` returns `{ merged, dropped }` in both cases; explain this in the commit. Alternatively, keep it reasonless by finishing with `DONE` and putting `ok: false` in teardown data. Do not do that: an `outcome: "success"` with failed acceptance would be a lie.
- `runTask` stays a helper. `taskRoute` and `validateDag` stay exported.

## 9. What changed in the Coding Agent's journal (0.1.0 → 0.2.0)

Compared on seven scripted scenarios: the main bugfix path, a feature, the fast profile, hook rejection, review-requested changes, spec-gate exhaustion and a step-budget failure. After normalizing timings, activity keys and `env_hash`, the journals are identical except for these changes:

1. **Bootstrap runs before intake.** It is the recipe's `setup`. Before, it ran between intake and specify. Its activities and `case.updated` events (`commands`, `baseline`) move up as one block. Why: bootstrap does not depend on intake, and in service mode `open()` must produce the first phase brief with commands and baseline known (14 §6.1, `run_start` runs the bootstrap). Model requests are unchanged, because the intake prompt never included bootstrap output. Consequence: a run that fails in intake now has `commands` and `baseline` in its case file.
2. **`run.started` gains `driver`** (`"embedded"` / `"service"`; 14 §2.3 requires the label). It also carries `version: "0.2.0"`.

Everything else is the same as before: model requests and tool specs (so cassettes and scripted fixtures are unaffected), activity names and inputs, gate verdicts, case updates, feedback texts, commit subjects, and failure reasons. A run started by 0.1.0 cannot be resumed by 0.2.0; finish it on the old version (12 §9).

## 10. Not built yet, and open questions

- **Service transports.** An MCP server that exposes 14 §6's surface on top of `HarnessSession`:
  - `run_start` → `open`;
  - `run_status` → `status`;
  - `phase_brief` → `currentPhase`;
  - `submit_<phase>` → `submit`;
  - our tools → `callTool`;
  - `finalize` → `verify` + `finish`;
  - `journal_read` → `events`.

  The MCP request id, or a client-supplied idempotency key, becomes the `requestId`. Then an HTTP equivalent.
- **Leases** (12 §5) so that two server processes cannot drive one run. Today a session assumes a single process per run.
- **Suspended runs**: resolving `UnknownOutcome` by signal (`approval.resolved`) and resuming. DurableContext cannot replay past `run.suspended` yet.
- **Read-only-phase backstop**: a setup-time snapshot plus an integrity check that fails if the tree changed during read-only phases (14 §3.3, last row). This is not in the coding recipe yet, so an external agent editing source during `localize` is not flagged; its edit simply becomes part of the implementation diff.
- **The agent chooses the spec command** in the coding recipe (both modes). 14 §3.2 says gate commands should be fixed by the harness. The spec gate still runs the submitted command.
- **`finalize` re-running every gate** (14 §3.2) in service mode: today `finish` runs teardown, and `verify()` runs the integrity checks on request.
- **SDK middleware and wrap drivers**: a driver that wraps another framework's loop, calling `guard` before its tools and `settle` on its submissions.
- **Python and Rust kernels** follow the TypeScript one. The journal format is already language-neutral (all events are `harnesskit/0.1`).

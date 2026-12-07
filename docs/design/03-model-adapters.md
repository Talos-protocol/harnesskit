# 03 — Model Adapters

Status: **Draft** · Owns: `adapters/*` registry items, `capabilities/*.json` · Depends on: core

Model agnosticism is a property of the **spec** (01), not of any one adapter. Adapters translate normalized requests to one provider's API and back, and declare what each model can do. Harnesses never branch on provider names, only on capabilities.

---

## 1. Adapter contract

```text
interface ModelAdapter {
  provider: string                                  # "anthropic", "openai", "gemini", "openai-compatible:<profile>"
  capabilities(model: string): ModelCapabilities    # from capabilities/<provider>.json + config overrides
  step(req: StepRequest, ctx): StepResult           # non-streaming call
  stream(req: StepRequest, ctx): Stream<StepDelta>  # streaming; final item carries the StepResult
  count_tokens?(req: StepRequest): int              # exact where the provider offers it, else estimate
}
```

**Normalization rules** every adapter must follow (tested by conformance):

1. Map normalized `role: "tool"` messages to the provider's tool-result shape, keeping call order.
2. Echo `Opaque` parts **and opaque sidecars** (§4.1) back to the **same provider and model** byte-for-byte. Drop them (with `adapter.dropped_part`) for any other model.
3. Map provider stop reasons onto the six normalized `stop` values. Unknown reasons become `end_turn`, with the raw value kept in `provider_meta`.
4. Report `usage` with cache read/write split and, when pricing is known, `cost_usd`.
5. Reject (`unsupported_capability`) rather than silently ignore a request field the model can't honour, unless the field is marked `preferred` by the caller.
6. Parse tool-call inputs as JSON; never string-match serialized input.
7. Never add, reorder or rewrite messages. Adapters translate; they don't edit.

## 2. Capability-driven behaviour

Harnesses and primitives express needs, and the runtime adapts:

| Need | If capable | Fallback when not |
|---|---|---|
| Structured final answer | `output_format` (structured output) | Tool with strict schema + "call `submit_result`" instruction; validate and re-ask once |
| Parallel tool calls | Allow multiple calls per step | Sequential execution; prompt omits parallel hints |
| Long context management | Server compaction / context clearing | Segment reset with structured summary (02 §6) |
| Reasoning depth control | `reasoning.effort` | Omitted; documented as a quality difference in eval reports |
| Mid-run operator instruction | Mid-conversation system message | Harness-origin user part with explicit marker |
| Refusal handling | `stop: refusal` + category | Treated as `end_turn`; verifier catches empty/refused output |

## 3. Things deliberately kept out of the core

| Feature | Why not in the core | How to reach it |
|---|---|---|
| Forcing a specific tool (`tool_choice: tool/any`) | Not supported on several current frontier models (including the newest Claude models), so harnesses must not depend on it | `auto` + strict schemas + instruction; or `output_format` |
| Sampling parameters (temperature, top_p) | Removed or rejected on several current models; hurts portability | `provider_options` where still supported |
| Provider prompt-cache breakpoints | Provider-specific placement rules | Adapter places them automatically from request structure; overrides in `provider_options` |
| Server-side tools (provider web search, code execution) | Provider-hosted, not portable | `provider_options.<provider>.server_tools`; harnesses keep a portable client-side alternative |

## 4. Provider mappings

| | Anthropic | OpenAI | Gemini | OpenAI-compatible (vLLM, Ollama, …) |
|---|---|---|---|---|
| Model ref | `anthropic:<id>` | `openai:<id>` | `gemini:<id>` (alias `google:`) | `openai-compatible:<profile>/<id>` |
| API | Messages API | Responses API, stateless (`store: false`) | `generateContent` (see below) | Chat Completions |
| TypeScript | `@anthropic-ai/sdk` | `openai` 7.63.0 (pinned) | `@google/genai` 3.6.1 (pinned) | raw `fetch` |
| Python | `anthropic` | not built | not built | not built |
| Rust | not built (raw HTTPS planned) | not built | not built | not built |
| Reasoning echo | thinking blocks → `Opaque` | reasoning items (`encrypted_content`) → `Opaque` | thought signatures → **sidecar** on the part they arrived on | `reasoning_content` / `reasoning_details` → sidecar, echoed per profile |
| Visible-part sidecars | none | original `message` / `function_call` item | original `Part` (with `thoughtSignature`) | original `arguments` string; reasoning field |
| Tool results | user-role `tool_result` blocks | `function_call_output` items, in call order | `functionResponse` parts: all calls, then all responses | `tool` role messages |
| Effort | `output_config.effort` | `reasoning.effort` (1:1) | `thinkingConfig.thinkingLevel` LOW…XHIGH; `max` rejected | `reasoning_effort` only where the profile lists levels |
| Usage | cache read/write split | uncached input = `input_tokens − cached − cache_write`; `reasoning_tokens` | uncached input = `prompt − cachedContent`; output = candidates + thoughts | `prompt_tokens − cached`; `reasoning_tokens` when reported |
| Refusals | `stop_reason: refusal` + `stop_details` | `refusal` content; `incomplete_details.reason: content_filter` | `SAFETY` / `PROHIBITED_CONTENT` / `BLOCKLIST` / `SPII` / `RECITATION` / … finish reasons; `promptFeedback.blockReason` | `finish_reason: content_filter`; `message.refusal` |
| Truncation | `max_tokens` | `status: incomplete` + `max_output_tokens` | `MAX_TOKENS` | `finish_reason: length` |

Each cell was checked against the provider's documentation when the adapter was written (2026-12-07; sources in 14-agent-agnostic.sources.md §11) and recorded in `capabilities/<provider>.json` with an `as_of` date. **The OpenAI, Gemini and OpenAI-compatible adapters are tested offline only** (mocked transports and cassettes): none has run against a live endpoint yet. `ts/test/live-adapters.test.ts` is the live smoke test (`HARNESSKIT_LIVE=1`).

All adapters are built by one registry, `adapterFor(modelRef, opts)` in `ts/src/adapters/index.ts`, which both CLIs and `harnesskit doctor` use. It imports each SDK lazily, checks the provider's key before any call (`MissingApiKeyError`), and `ModelRouter` lets one cassette record a run whose roles use different providers.

Rust adapters will use feature flags (`--features anthropic,openai,google,oai-compat`) so users compile only what they use. They are the strongest test of the spec: with no SDK, every field mapping is explicit and covered by cassettes.

### 4.1 Opaque sidecars (spec addition, still `harnesskit/0.1`)

Gemini puts its thought signature **on** the function-call or text part it belongs to, and DeepSeek returns `reasoning_content` beside `tool_calls` on one message. A separate `Opaque` part cannot carry that without reordering content, so text and tool-call parts take an optional sidecar:

```text
TextPart     { type: "text", text, opaque?: OpaqueSidecar }
ToolCallPart { type: "tool_call", id, name, input, opaque?: OpaqueSidecar }
OpaqueSidecar { provider, model, payload }      # same echo rule as Opaque
```

The field is optional and additive, so the spec version stays `harnesskit/0.1`: every existing message, journal and golden is unchanged, and events still carry `v: "harnesskit/0.1"` (bumping would have changed every event and request hash for no behavioural gain). Validators built from an older `messages.schema.json` (`additionalProperties: false`) reject sidecar-bearing parts; only the Gemini, OpenAI and OpenAI-compatible adapters produce them. The Python and Rust ports treat parts as JSON and carry sidecars through unchanged; the `opaque-sidecar` conformance case proves it across all three languages, including cross-language resume. `Usage` gained an optional `reasoning_tokens` (already counted in `output_tokens`) under the same rule.

A sidecar holds the provider's **original** item, so the same model gets it back byte-for-byte (ids, raw argument strings, signatures). Any other model gets a part rebuilt from the visible fields and never sees the sidecar.

### 4.2 Model switches happen at turn boundaries only

Opaque data is dropped for a different model, and some providers reject a turn whose pending calls lost their reasoning (Gemini `generateContent`: missing current-turn signature → 400; DeepSeek: `reasoning_content` required inside a tool loop). So a model may only change where no tool call is pending. In the current runtime a loop uses one model for its whole life, and harnesses pick models per phase, each phase being a new loop. `runLoop` enforces the rule at that boundary: history ending in unanswered tool calls raises `PendingToolCallsError` before any request (`pendingToolCalls(messages)` is exported for routers). `runLoop` always answers every call before it returns, so phase handoffs (`withFeedback`) never trip it.

### OpenAI adapter notes

- Stateless only: `store: false`, `include: ["reasoning.encrypted_content"]`, full input every step. `previous_response_id` is never sent and `provider_options.openai` cannot set it (or `store`, `input`, `instructions`, `tools`), so a journal or cassette replays without the server.
- Reasoning items become `Opaque{provider: "openai", model}`; message and function-call items ride as sidecars. Opaque data is tagged with the **requested** model id, not the snapshot the response names, so the echo check matches on the next step.
- Function tools are sent `strict: true` only when the schema already meets strict rules (every object closed and fully required); otherwise `strict: false`. Schemas are never rewritten.
- Malformed `arguments` JSON stays the raw string as `input`; the runtime then answers with an `is_error` result (rule 6). Function calls with `status: incomplete` are dropped, never executed.
- `parallel_tool_calls` is left at the API default (allowed) unless `provider_options.openai.parallel_tool_calls` is set; the runtime executes calls sequentially either way.
- `status: failed` throws. Unknown output items (server-side tools) are kept as `Opaque` for the same model.

### Gemini adapter notes

**API choice: `generateContent`, not the Interactions API.** Google now calls `generateContent` legacy (still fully supported) and recommends Interactions, which went GA in June 2026. Both can run stateless with full history, function calling and signatures: Interactions with `store: false` and every model step (including `thought` steps) resent exactly, `generateContent` natively. We chose `generateContent` for this first adapter because:

1. **Its response contract is documented where the adapter needs it.** Truncation (`MAX_TOKENS`), safety and policy blocks (`SAFETY`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `SPII`, `RECITATION`, …), `promptFeedback.blockReason`, and usage (`cachedContentTokenCount`, `thoughtsTokenCount`) are all specified. The Interactions documentation (fetched 2026-12-07) does not define its `status` values or say how truncation or safety blocks are reported, so a refusal or `max_tokens` mapping there would be a guess.
2. **Stateless is its native shape.** Interactions stores by default (55 days on the paid tier) and is stateless only when every request remembers `store: false`. With `generateContent` nothing is stored by construction, which keeps journals and cassettes the only state.
3. **The signature rules are exact and testable.** Signatures sit on the first `functionCall` of each step (and optionally the last text part); omitting a current-turn one is a 400. The sidecar keeps each on its own part; parallel calls go back as all calls, then all responses.
4. **One request shape for AI Studio and Vertex** in the same SDK, for the later `google-vertex` provider.

The cost is the legacy label. Moving to Interactions later is an adapter-internal change: its `thought` steps map to plain `Opaque` parts, which the spec already has. Revisit when the Interactions docs define status and safety semantics.

- `functionCall.id` may be absent from the Gemini API. The adapter then derives an id (`hkg_` + 16 hex of SHA-256 over history length, part index and the part), unique within a conversation and identical on replay, and never sends it back to Gemini.
- Tool results become `functionResponse {name, response: {output}}`, or `{error}` for `is_error`; the name comes from the earlier call (append-only history guarantees it exists).
- Effort `max` throws `unsupported_capability`: no Gemini model has a level above `XHIGH`, and only some have `XHIGH` (`capabilities/gemini.json`). `CONTINUATION` (long-decode pause) maps to `max_tokens`, since the adapter does not resume long decodes.
- `provider_options.gemini` is merged into `config` (e.g. `safetySettings`); it cannot replace system instruction, tools, tool config, token limit or thinking config.

### OpenAI-compatible adapter notes

- One adapter, many **profiles** (built-ins: `openrouter`, `deepseek`, `groq`, `together`, `ollama`, `vllm`, `lmstudio`; more in `harnesskit.json` `openaiCompatible`). Flags per profile, with per-model overrides: `tools`, `parallelToolCalls`, `streamingUsage`, `stream`, `reasoningField`, `reasoningEcho`, `effortLevels`, `apiKeyEnv`. Where the research did not establish a flag, the built-in uses the conservative value and says so in its `source`.
- Degrades honestly: a model without tool calling throws `unsupported_capability` on the first step that offers tools, before any request; a 400 that mentions tools says the model may not support them. Without `parallelToolCalls`, `parallel_tool_calls: false` is sent. Streaming is used only when the endpoint reports usage on streams, so usage is never estimated.
- Opaque data is tagged `provider: "openai-compatible:<profile>"` plus the upstream model id (doc 14 §7.2), so OpenRouter reasoning is tied to the endpoint and the model behind it.
- DeepSeek-style `reasoning_content` and OpenRouter `reasoning_details` are captured as a sidecar on the assistant message's first part and echoed (only to the same profile and model) when `reasoningEcho` is on. Groq and vLLM capture but do not echo.

### Anthropic adapter notes (current models)

Capability entries the Anthropic adapter must encode for the current generation (Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2):

- Reasoning is adaptive or always-on; depth is controlled by **effort** (`low` … `max`), not token budgets. Opus 5.5's effort defaults to `medium`, so harness configs set it explicitly.
- Forced tool choice is rejected → `tools.forced_choice: false`.
- Thinking blocks must be passed back unchanged, and the history-editing check makes append-only history mandatory → `reasoning.returns: "opaque_required"`.
- `refusal` stop reason with a category; the routing primitive can use provider-side fallbacks through `provider_options`, or its own fallback chain.
- Server compaction, context clearing and mid-conversation system messages are available → used by the context pipeline when present.

## 5. Retries and fallbacks

```text
RetryPolicy { max_attempts: 4, base_delay_ms: 500, max_delay_ms: 20_000, jitter: "full", honour_retry_after: true }
```

- Retry only `ModelError(retryable)`. Never retry `invalid_request` or `auth`.
- Streaming requests that fail mid-stream are retried from the start of the step; partial output is discarded and recorded as `model.retry`.
- Fallback chains (on refusal, overload or capacity) belong to the **routing** primitive (04 §4), not the adapter. Adapters only report what happened.

## 6. Cassettes (record / replay)

`CassetteAdapter` wraps any adapter:

```
           StepRequest ──▶ canonicalise (RFC 8785) ──▶ sha256 ──▶ request_hash
                                                                     │
   mode=record:  call inner adapter ──▶ store { request_hash, normalized request, StepResult, stream chunks }
   mode=replay:  look up request_hash ──▶ return stored result (or fail with a diff of the closest entry)
   mode=live:    pass through
```

- Cassettes store **normalized** requests and results, so a cassette recorded by the TypeScript harness replays identically in Python and Rust. One recording powers all three conformance suites.
- Secrets and auth headers are never recorded; only normalized data is.
- A replay miss shows a field-level diff against the closest recorded request, which is how cross-language drift shows up in CI.

## 7. Model references and defaults

- Model references are explicit strings: `anthropic:claude-opus-5-5`, `openai:gpt-6.2-sol`, `gemini:gemini-4-hydrogen` (alias `google:`), `openai-compatible:<profile>/<model>` (alias `oai-compat:`). The provider is everything before the first `:`; the model id is the rest and may contain `:` and `/` (`openai-compatible:ollama/llama3.1:8b`, `openai-compatible:openrouter/openai/gpt-6.2-sol`). `parseModelRef` in `ts/src/adapters/index.ts` is the one parser.
- Reference harness configs default to `anthropic:claude-opus-5-5` for the main loop, with `anthropic:claude-sonnet-5-5` or `anthropic:claude-haiku-5-5` for high-volume worker sub-agents. These are defaults in a visible config file, not hard-coded, and the eval matrix (06) runs every harness on every supported provider.
- Pricing in `capabilities/*.json` (`anthropic.json`, `openai.json`, `gemini.json`) is dated and used only for cost reporting; `ts/src/evals/pricing.ts` reads every file, indexed by `provider` and `aliases`. Unknown values are `null` and make the cost `null`, never a guess. Stale pricing is flagged in eval reports. OpenAI-compatible endpoints have no pricing table.

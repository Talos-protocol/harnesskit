# 03 — Model Adapters

Status: **Draft** · Owns: `adapters/*` registry items, `capabilities/*.json` · Depends on: core

Model agnosticism is a property of the **spec** (01), not of any one adapter. Adapters translate normalized requests to one provider's API and back, and declare what each model can do. Harnesses never branch on provider names, only on capabilities.

---

## 1. Adapter contract

```text
interface ModelAdapter {
  provider: string                                  # "anthropic", "openai", "google", "oai-compat"
  capabilities(model: string): ModelCapabilities    # from capabilities/<provider>.json + config overrides
  step(req: StepRequest, ctx): StepResult           # non-streaming call
  stream(req: StepRequest, ctx): Stream<StepDelta>  # streaming; final item carries the StepResult
  count_tokens?(req: StepRequest): int              # exact where the provider offers it, else estimate
}
```

**Normalization rules** every adapter must follow (tested by conformance):

1. Map normalized `role: "tool"` messages to the provider's tool-result shape, keeping call order.
2. Echo `Reasoning.opaque` / `Opaque` parts back to the **same provider and model** byte-for-byte. Drop them (with `adapter.dropped_part`) for any other model.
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

## 4. Provider mappings (v0)

| | Anthropic | OpenAI | Google | OpenAI-compatible (vLLM, Ollama, …) |
|---|---|---|---|---|
| API | Messages API | Responses API | Gemini API | Chat Completions |
| TypeScript | `@anthropic-ai/sdk` | official SDK | official SDK | raw HTTP (fetch) |
| Python | `anthropic` | official SDK | official SDK | raw HTTP (httpx) |
| Rust | **raw HTTPS** (reqwest + serde + SSE) — no official SDK | raw HTTPS | raw HTTPS | raw HTTPS |
| Reasoning echo | thinking blocks → `Reasoning.opaque` | reasoning items → `Reasoning.opaque` | thought signatures → `Opaque` | usually none |
| Tool results | user-role `tool_result` blocks | function-call output items | function responses | `tool` role messages |
| Caching | prefix cache, automatic + explicit breakpoints | automatic prefix cache | context caching | server-dependent |
| Refusals | `stop_reason: refusal` + `stop_details` | refusal content | safety finish reasons | n/a |

Each cell is verified against the provider's current documentation when the adapter is written, and recorded in `capabilities/<provider>.json` with an `as_of` date. This table is a planning aid, not the source of truth.

Rust adapters use feature flags (`--features anthropic,openai,google,oai-compat`) so users compile only what they use. They are the strongest test of the spec: with no SDK, every field mapping is explicit and covered by cassettes.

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

- Model references are explicit strings: `anthropic:claude-opus-5-5`, `openai:<model-id>`, `google:<model-id>`, `oai-compat:<base-url-alias>/<model>`.
- Reference harness configs default to `anthropic:claude-opus-5-5` for the main loop, with `anthropic:claude-sonnet-5-5` or `anthropic:claude-haiku-5-5` for high-volume worker sub-agents. These are defaults in a visible config file, not hard-coded, and the eval matrix (06) runs every harness on every supported provider.
- Pricing in `capabilities/*.json` is dated and used only for cost reporting. Stale pricing is flagged in eval reports.

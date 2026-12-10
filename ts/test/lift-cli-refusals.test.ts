import assert from "node:assert/strict";
import { test } from "node:test";
import { CLIS } from "../src/evals/lift/agents/cli.ts";
import { PROVIDER_REFUSAL } from "../src/evals/lift/runner.ts";

/*
 * A plan's usage limit must stop a round and leave the trial unrecorded, never count as a wrong
 * answer. Found on 2026-12-10: Codex reported the limit only in its event stream, stderr held
 * unrelated noise, and 51 refused trials were recorded as unresolved.
 */

test("codex: a failed turn's message is the trial's error, and a usage limit is a provider refusal", () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"t"}',
    '{"type":"turn.started"}',
    '{"type":"error","message":"You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 4:25 PM."}',
    '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/settings/usage to purchase more credits or try again at 4:25 PM."}}',
  ].join("\n");
  const r = CLIS.codex.parse(stdout);
  assert.match(r.error ?? "", /usage limit/);
  assert.ok(PROVIDER_REFUSAL.test(`codex exited 1: ${r.error}`));
  // A normal run has no error.
  assert.equal(CLIS.codex.parse('{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}').error, undefined);
});

test("claude: an errored result event is the trial's error", () => {
  const r = CLIS.claude.parse('{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Claude AI usage limit reached|1765380000","total_cost_usd":0}');
  assert.ok(r.error && PROVIDER_REFUSAL.test(r.error));
  assert.equal(CLIS.claude.parse('{"type":"result","is_error":false,"result":"done","total_cost_usd":0.01}').error, undefined);
});

test("provider refusal patterns: limits and billing, not ordinary failures", () => {
  for (const m of ["HTTP 429 Too Many Requests", "rate limit exceeded", "You've hit your usage limit", "Claude AI usage limit reached", "insufficient credit balance"]) assert.ok(PROVIDER_REFUSAL.test(m), m);
  for (const m of ["AssertionError: 2 != 5", "md: invalid name: exceeds maximum length of 64 characters", "timeout"]) assert.ok(!PROVIDER_REFUSAL.test(m), m);
});

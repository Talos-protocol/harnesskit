import assert from "node:assert/strict";
import { test } from "node:test";
import { modelId, toAnthropicMessages } from "../src/adapters/anthropic.ts";
import type { Message } from "../src/core/types.ts";

test("model refs map to Anthropic model ids", () => {
  assert.equal(modelId("anthropic:claude-opus-5-5"), "claude-opus-5-5");
  assert.throws(() => modelId("openai:gpt"));
});

test("history maps without reordering; thinking echoed only to the model that wrote it", () => {
  const thinking = { type: "thinking", thinking: "", signature: "s1" };
  const history: Message[] = [
    { role: "user", parts: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      parts: [
        { type: "opaque", provider: "anthropic", model: "claude-opus-5-5", payload: thinking },
        { type: "text", text: "calling" },
        { type: "tool_call", id: "t1", name: "add", input: { a: 1, b: 2 } },
      ],
    },
    { role: "tool", parts: [{ type: "tool_result", call_id: "t1", content: [{ type: "text", text: "3" }], is_error: false }] },
  ];
  const same = toAnthropicMessages(history, "claude-opus-5-5");
  assert.deepEqual(same[1], {
    role: "assistant",
    content: [thinking, { type: "text", text: "calling" }, { type: "tool_use", id: "t1", name: "add", input: { a: 1, b: 2 } }],
  });
  assert.deepEqual(same[2], { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "3" }], is_error: false }] });
  const other = toAnthropicMessages(history, "claude-sonnet-5-5");
  assert.equal((other[1]!.content as unknown[]).length, 2, "opaque block dropped for a different model");
});

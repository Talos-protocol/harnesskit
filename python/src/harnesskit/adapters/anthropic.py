"""Anthropic Messages API adapter (mirrors ts/src/adapters/anthropic.ts).

Thinking blocks become opaque parts echoed byte-for-byte to the same model only.
Server-side refusal fallbacks are on by default. Forced tool choice is never sent.
"""

from __future__ import annotations

from typing import Any

PROVIDER = "anthropic"
FALLBACK_BETA = "server-side-fallback-2026-07-01"

_STOP = {
    "tool_use": "tool_use",
    "max_tokens": "max_tokens",
    "model_context_window_exceeded": "max_tokens",
    "stop_sequence": "stop_sequence",
    "pause_turn": "pause",
    "refusal": "refusal",
}


def model_id(ref: str) -> str:
    provider, _, mid = ref.partition(":")
    if provider != PROVIDER or not mid:
        raise ValueError(f"not an anthropic model ref: {ref}")
    return mid


def to_anthropic_messages(messages: list[dict[str, Any]], model: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for m in messages:
        content: list[dict[str, Any]] = []
        for p in m["parts"]:
            t = p["type"]
            if t == "text" and p["text"] != "":
                content.append({"type": "text", "text": p["text"]})
            elif t == "tool_call":
                content.append({"type": "tool_use", "id": p["id"], "name": p["name"], "input": p["input"]})
            elif t == "tool_result":
                content.append({"type": "tool_result", "tool_use_id": p["call_id"], "content": [{"type": "text", "text": c["text"]} for c in p["content"]], "is_error": p["is_error"]})
            elif t == "opaque" and p["provider"] == PROVIDER and p["model"] == model:
                content.append(p["payload"])
        if not content:
            continue
        role = "assistant" if m["role"] == "assistant" else "user"
        if out and out[-1]["role"] == role:
            out[-1]["content"].extend(content)
        else:
            out.append({"role": role, "content": content})
    return out


class AnthropicAdapter:
    provider = PROVIDER

    def __init__(self, client: Any | None = None, fallbacks: str | None = "default") -> None:
        if client is None:
            from anthropic import AsyncAnthropic  # optional dependency: pip install harnesskit[anthropic]

            client = AsyncAnthropic()
        self.client = client
        self.fallbacks = fallbacks

    async def step(self, req: dict[str, Any]) -> dict[str, Any]:
        model = model_id(req["model"])
        params: dict[str, Any] = {
            "model": model,
            "max_tokens": req["max_output_tokens"],
            "system": req["system"],
            "messages": to_anthropic_messages(req["messages"], model),
        }
        if req["tools"] and req.get("tool_choice") != "none":
            params["tools"] = [{"name": t["name"], "description": t["description"], "input_schema": t["input_schema"]} for t in req["tools"]]
        if req.get("reasoning"):
            params["output_config"] = {"effort": req["reasoning"]["effort"]}
        if self.fallbacks:
            params["betas"] = [FALLBACK_BETA]
            params["fallbacks"] = self.fallbacks
        res = await self.client.beta.messages.create(**params)
        usage = {
            "input_tokens": res.usage.input_tokens,
            "output_tokens": res.usage.output_tokens,
            "cache_read_tokens": res.usage.cache_read_input_tokens or 0,
            "cache_write_tokens": res.usage.cache_creation_input_tokens or 0,
        }
        if res.stop_reason == "refusal":
            details = getattr(res, "stop_details", None)
            return {
                "message": {"role": "assistant", "parts": []},
                "stop": "refusal",
                "refusal": {"category": getattr(details, "category", None), "explanation": getattr(details, "explanation", None)},
                "usage": usage,
                "model": f"{PROVIDER}:{res.model}",
            }
        parts: list[dict[str, Any]] = []
        for block in res.content:
            if block.type == "text":
                parts.append({"type": "text", "text": block.text})
            elif block.type == "tool_use":
                parts.append({"type": "tool_call", "id": block.id, "name": block.name, "input": block.input})
            elif block.type in ("thinking", "redacted_thinking", "compaction"):
                parts.append({"type": "opaque", "provider": PROVIDER, "model": res.model, "payload": block.model_dump(exclude_none=True)})
        return {"message": {"role": "assistant", "parts": parts}, "stop": _STOP.get(res.stop_reason or "", "end_turn"), "usage": usage, "model": f"{PROVIDER}:{res.model}"}

"""The runtime loop (design doc 02 §1). Mirrors ts/src/runtime/loop.ts event-for-event."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Protocol

from .durable import Crash, DurableContext
from .jcs import hash_value
from .tool import DEFAULT_MAX_RESULT_CHARS, Tool, effect_of, truncate_code_points


class ModelAdapter(Protocol):
    provider: str

    async def step(self, req: dict[str, Any]) -> dict[str, Any]: ...


BeforeTool = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


@dataclass
class LoopConfig:
    model: str
    adapter: ModelAdapter
    system: str
    messages: list[dict[str, Any]]
    tools: list[Tool]
    max_steps: int
    max_output_tokens: int
    max_tokens: int | None = None
    effort: str | None = None
    before_tool: BeforeTool | None = None
    phase: str = "main"


@dataclass
class LoopResult:
    outcome: str
    messages: list[dict[str, Any]]
    final_text: str
    steps: int
    usage: dict[str, int]
    submitted: dict[str, Any] | None = field(default=None)


async def run_loop(ctx: DurableContext, cfg: LoopConfig) -> LoopResult:
    messages = list(cfg.messages)
    tools = {t.spec["name"]: t for t in cfg.tools}
    specs = sorted((t.spec for t in cfg.tools), key=lambda s: s["name"])
    usage = {"input_tokens": 0, "output_tokens": 0}
    phase = cfg.phase
    final_text = ""

    def done(outcome: str, steps: int, submitted: dict[str, Any] | None = None) -> LoopResult:
        return LoopResult(outcome, messages, final_text, steps, dict(usage), submitted)

    for step in range(cfg.max_steps):
        ctx.emit("step.started", {"phase": phase, "step": step})
        req: dict[str, Any] = {
            "model": cfg.model,
            "system": cfg.system,
            "messages": messages,
            "tools": specs,
            "tool_choice": "auto",
            "max_output_tokens": cfg.max_output_tokens,
        }
        if cfg.effort:
            req["reasoning"] = {"effort": cfg.effort}
        ctx.emit("model.request", {"phase": phase, "step": step, "request_hash": hash_value(req)})

        async def call_model(_key: str, req: dict[str, Any] = req) -> dict[str, Any]:
            return await cfg.adapter.step(req)

        result = await ctx.activity("model.call", req, call_model, "pure")
        msg = result["message"]
        ctx.emit("model.response", {"phase": phase, "step": step, "stop": result["stop"], "usage": result["usage"], "parts": msg["parts"], "model": result["model"]})
        usage["input_tokens"] += result["usage"]["input_tokens"]
        usage["output_tokens"] += result["usage"]["output_tokens"]
        messages.append(msg)
        final_text = "".join(p["text"] for p in msg["parts"] if p["type"] == "text")

        if result["stop"] == "refusal":
            return done("refusal", step + 1)
        calls = [p for p in msg["parts"] if p["type"] == "tool_call"]
        if not calls:
            return done("max_tokens" if result["stop"] == "max_tokens" else "end_turn", step + 1)

        result_parts: list[dict[str, Any]] = []
        submitted: dict[str, Any] | None = None
        for call in calls:
            ctx.emit("tool.call", {"phase": phase, "step": step, "call_id": call["id"], "name": call["name"], "input": call["input"]})
            tool = tools.get(call["name"])
            out = await _execute_tool(ctx, tool, call, cfg.before_tool)
            max_chars = (tool.spec.get("max_result_chars") if tool else None) or DEFAULT_MAX_RESULT_CHARS
            content = truncate_code_points(out["content"], max_chars)
            is_error = out.get("is_error") is True
            ctx.emit("tool.result", {"phase": phase, "step": step, "call_id": call["id"], "is_error": is_error, "content": content})
            result_parts.append({"type": "tool_result", "call_id": call["id"], "content": [{"type": "text", "text": content}], "is_error": is_error})
            if not is_error and tool is not None and tool.terminal and submitted is None:
                submitted = {"name": call["name"], "input": call["input"]}
        messages.append({"role": "tool", "parts": result_parts})

        if submitted is not None:
            return done("submitted", step + 1, submitted)
        if cfg.max_tokens is not None and usage["input_tokens"] + usage["output_tokens"] > cfg.max_tokens:
            ctx.emit("budget.exceeded", {"phase": phase, "kind": "tokens", "used": usage["input_tokens"] + usage["output_tokens"], "limit": cfg.max_tokens})
            return done("budget_exhausted", step + 1)

    ctx.emit("budget.exceeded", {"phase": phase, "kind": "steps", "used": cfg.max_steps, "limit": cfg.max_steps})
    return done("budget_exhausted", cfg.max_steps)


async def _execute_tool(ctx: DurableContext, tool: Tool | None, call: dict[str, Any], before_tool: BeforeTool | None) -> dict[str, Any]:
    if tool is None:
        return {"content": f"Unknown tool: {call['name']}", "is_error": True}
    decision = await before_tool(call) if before_tool else {}
    if "deny" in decision:
        return {"content": f"Denied: {decision['deny']}", "is_error": True}
    required = tool.spec["input_schema"].get("required", [])
    inp = call["input"]
    missing = [k for k in required if not isinstance(inp, dict) or k not in inp]
    if missing:
        return {"content": f"Invalid input: missing required field(s): {', '.join(missing)}", "is_error": True}

    async def run(key: str) -> dict[str, Any]:
        try:
            out = await tool.run(inp, key)
            return {"content": out["content"], "is_error": out.get("is_error") is True}
        except Crash:
            raise
        except Exception as err:  # tool errors go back to the model as results (02 §4)
            return {"content": f"Error: {err}", "is_error": True}

    reconcile = None
    if tool.reconcile is not None:
        rec = tool.reconcile

        async def reconcile(key: str) -> dict[str, Any] | None:
            o = await rec(key)
            return None if o is None else {"content": o["content"], "is_error": o.get("is_error") is True}

    return await ctx.activity(f"tool:{call['name']}", inp, run, effect_of(tool.spec), reconcile)

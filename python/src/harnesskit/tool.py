"""Tool interface (mirrors ts/src/runtime/tool.ts)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

DEFAULT_MAX_RESULT_CHARS = 20_000

ToolOutput = dict[str, Any]  # {"content": str, "is_error": bool}


@dataclass
class Tool:
    spec: dict[str, Any]
    run: Callable[[Any, str], Awaitable[ToolOutput]]  # (input, idempotency key)
    terminal: bool = False
    reconcile: Callable[[str], Awaitable[ToolOutput | None]] | None = field(default=None)


def effect_of(spec: dict[str, Any]) -> str:
    if spec.get("effect"):
        return spec["effect"]
    a = spec["annotations"]
    if a["read_only"]:
        return "pure"
    if a["open_world"]:
        return "idempotent_external" if a["idempotent"] else "external"
    return "sandbox"


def truncate_code_points(s: str, max_chars: int) -> str:
    if len(s) <= max_chars:
        return s
    return f"{s[:max_chars]}\n[truncated: {len(s) - max_chars} more characters]"

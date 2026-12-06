"""Scripted model adapters for tests and conformance."""

from __future__ import annotations

import copy
from typing import Any


class ConversationScriptAdapter:
    """Reply = script[number of assistant messages in the request]. Resume-safe."""

    provider = "scripted"

    def __init__(self, script: list[dict[str, Any]]) -> None:
        self.script = script

    async def step(self, req: dict[str, Any]) -> dict[str, Any]:
        n = sum(1 for m in req["messages"] if m["role"] == "assistant")
        if n >= len(self.script):
            raise RuntimeError(f"script exhausted at assistant turn {n}")
        return copy.deepcopy(self.script[n])

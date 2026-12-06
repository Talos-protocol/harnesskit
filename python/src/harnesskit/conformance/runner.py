"""Conformance runner (mirrors ts/src/conformance/runner.ts)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from ..adapters.scripted import ConversationScriptAdapter
from ..durable import Crash, DurableContext, UnknownOutcome
from ..jcs import canonicalize
from ..journal import Event, FileJournalStore
from ..loop import LoopConfig, run_loop
from ..tool import Tool

CONFORMANCE_DIR = Path(os.environ.get("HARNESSKIT_CONFORMANCE_DIR", Path(__file__).resolve().parents[4] / "conformance"))
RUN_ID = "conformance"


class _ExternalStore:
    def __init__(self, path: str) -> None:
        self.path = path

    def read(self) -> dict[str, str]:
        if not os.path.exists(self.path):
            return {}
        with open(self.path, encoding="utf-8") as f:
            return json.load(f)

    def write(self, key: str, value: str) -> None:
        s = self.read()
        s[key] = value
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(s, f)


def load_tool_specs() -> dict[str, dict[str, Any]]:
    with open(CONFORMANCE_DIR / "tools.json", encoding="utf-8") as f:
        return {s["name"]: s for s in json.load(f)}


def _fake_tools(names: list[str], store: _ExternalStore, crash_in_tool: str | None) -> list[Tool]:
    specs = load_tool_specs()
    crashed = {"done": False}

    def maybe_crash(name: str) -> None:
        if crash_in_tool == name and not crashed["done"]:
            crashed["done"] = True
            raise Crash()

    async def add(i: Any, _k: str) -> dict[str, Any]:
        return {"content": str(i["a"] + i["b"])}

    async def echo(i: Any, _k: str) -> dict[str, Any]:
        return {"content": i["text"]}

    async def fail(_i: Any, _k: str) -> dict[str, Any]:
        return {"content": "boom", "is_error": True}

    async def submit(_i: Any, _k: str) -> dict[str, Any]:
        return {"content": "submitted"}

    async def post_comment(i: Any, key: str) -> dict[str, Any]:
        store.write(key, i["body"])
        maybe_crash("post_comment")
        return {"content": f"posted {key}"}

    async def post_comment_reconcile(key: str) -> dict[str, Any] | None:
        return {"content": f"posted {key}"} if key in store.read() else None

    async def page_oncall(i: Any, _k: str) -> dict[str, Any]:
        maybe_crash("page_oncall")
        return {"content": f"paged {i['who']}"}

    impl = {
        "add": dict(run=add),
        "echo": dict(run=echo),
        "fail": dict(run=fail),
        "submit": dict(run=submit, terminal=True),
        "post_comment": dict(run=post_comment, reconcile=post_comment_reconcile),
        "page_oncall": dict(run=page_oncall),
    }
    return [Tool(spec=specs[n], **impl[n]) for n in names]


async def run_case(case: dict[str, Any], journal: str, crash_after: int | None = None, crash_in_tool: str | None = None) -> int:
    ctx = DurableContext(FileJournalStore(journal), RUN_ID, crash_after_appends=crash_after)
    external = _ExternalStore(f"{journal}.external.json")
    try:
        ctx.emit("run.started", {"name": case["name"], "model": case["model"], "budgets": {"max_steps": case["max_steps"]}})
        result = await run_loop(
            ctx,
            LoopConfig(
                model=case["model"],
                adapter=ConversationScriptAdapter(case["script"]),
                system=case["system"],
                messages=[{"role": "user", "parts": [{"type": "text", "text": case["user"]}]}],
                tools=_fake_tools(case["tools"], external, crash_in_tool),
                max_steps=case["max_steps"],
                max_output_tokens=case["max_output_tokens"],
            ),
        )
        finished: dict[str, Any] = {"outcome": result.outcome, "steps": result.steps, "usage": result.usage}
        if result.submitted is not None:
            finished["submitted"] = result.submitted
        ctx.emit("run.finished", finished)
        return 0
    except Crash:
        return 75
    except UnknownOutcome:
        return 76


def normalize(events: list[Event]) -> list[str]:
    out = []
    for e in events:
        data = {k: v for k, v in e["data"].items() if k != "reconciled"}
        out.append(canonicalize({"seq": e["seq"], "type": e["type"], "data": data}))
    return out


def load_case(path: str | Path) -> dict[str, Any]:
    with open(path, encoding="utf-8") as f:
        return json.load(f)

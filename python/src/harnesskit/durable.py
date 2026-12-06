"""Durable execution by positional replay (design doc 12 §1). Mirrors ts/src/durable/context.ts."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Literal, TypeVar

from . import SPEC_VERSION
from .jcs import canonicalize, hash_value
from .journal import Event, JournalStore

Effect = Literal["pure", "sandbox", "idempotent_external", "external"]
T = TypeVar("T")


class Crash(BaseException):
    """Simulated process death. BaseException so ordinary `except Exception` never swallows it."""


class UnknownOutcome(Exception):
    def __init__(self, key: str) -> None:
        super().__init__(f"unknown outcome for activity {key}")
        self.key = key


class NondeterminismError(Exception):
    pass


class ActivityError(Exception):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class DurableContext:
    def __init__(
        self,
        store: JournalStore,
        run_id: str,
        clock: Callable[[], str] | None = None,
        crash_after_appends: int | None = None,
    ) -> None:
        self.store = store
        self.run_id = run_id
        self._recorded = store.load()
        self._cursor = 0
        self._next_seq = len(self._recorded)
        self._activity_index = 0
        self._appends = 0
        self._clock = clock or _now
        self._crash_after = crash_after_appends

    @property
    def replaying(self) -> bool:
        return self._cursor < len(self._recorded)

    def emit(self, type_: str, data: dict[str, Any]) -> Event:
        if self._cursor < len(self._recorded):
            rec = self._recorded[self._cursor]
            if rec["type"] != type_ or canonicalize(rec["data"]) != canonicalize(data):
                raise NondeterminismError(
                    f"replay mismatch at seq {rec['seq']}: journal has {rec['type']} "
                    f"{canonicalize(rec['data'])[:200]}, code emitted {type_} {canonicalize(data)[:200]}"
                )
            self._cursor += 1
            return rec
        event = {"v": SPEC_VERSION, "run_id": self.run_id, "seq": self._next_seq, "ts": self._clock(), "type": type_, "data": data}
        self._next_seq += 1
        self.store.append(event)
        self._appends += 1
        if self._crash_after is not None and self._appends >= self._crash_after:
            raise Crash()
        return event

    async def activity(
        self,
        name: str,
        input_: Any,
        fn: Callable[[str], Awaitable[T]],
        effect: Effect,
        reconcile: Callable[[str], Awaitable[T | None]] | None = None,
    ) -> T:
        key = f"{self.run_id}:{self._activity_index}"
        self._activity_index += 1
        started_was_recorded = self._cursor < len(self._recorded)
        self.emit("activity.started", {"name": name, "key": key, "input_hash": hash_value(input_), "effect": effect})

        if self._cursor < len(self._recorded):
            rec = self._recorded[self._cursor]
            if rec["type"] == "activity.completed" and rec["data"].get("key") == key:
                self._cursor += 1
                return rec["data"]["result"]
            if rec["type"] == "activity.failed" and rec["data"].get("key") == key:
                self._cursor += 1
                raise ActivityError(str(rec["data"]["error"]))
            raise NondeterminismError(f"expected completion of {key} at seq {rec['seq']}, found {rec['type']}")

        if started_was_recorded and effect == "external":
            if reconcile is None:
                self.emit("run.suspended", {"reason": "unknown_outcome", "key": key, "name": name})
                raise UnknownOutcome(key)
            prior = await reconcile(key)
            if prior is not None:
                self.emit("activity.completed", {"key": key, "result": prior, "reconciled": True})
                return prior

        try:
            result = await fn(key)
        except Exception as err:  # Crash is a BaseException and propagates
            self.emit("activity.failed", {"key": key, "error": str(err)})
            raise
        self.emit("activity.completed", {"key": key, "result": result})
        return result

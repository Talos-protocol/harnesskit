"""Append-only journal storage (design doc 12 §2): one fsync'd JSONL file per run."""

from __future__ import annotations

import copy
import json
import os
from typing import Any, Protocol

Event = dict[str, Any]


class JournalStore(Protocol):
    def load(self) -> list[Event]: ...
    def append(self, event: Event) -> None: ...


class MemoryJournalStore:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def load(self) -> list[Event]:
        return copy.deepcopy(self.events)

    def append(self, event: Event) -> None:
        self.events.append(copy.deepcopy(event))


class FileJournalStore:
    def __init__(self, path: str) -> None:
        self.path = path

    def load(self) -> list[Event]:
        if not os.path.exists(self.path):
            return []
        with open(self.path, "rb") as f:
            raw = f.read()
        # Bytes after the last newline are a torn write: the process died
        # mid-append, so that event never happened. Cut them off, or the next
        # append would be glued onto the partial line.
        end = raw.rfind(b"\n") + 1
        if end < len(raw):
            with open(self.path, "r+b") as f:
                f.truncate(end)
                f.flush()
                os.fsync(f.fileno())
        lines = [l for l in raw[:end].decode("utf-8").split("\n") if l.strip()]
        out: list[Event] = []
        for i, line in enumerate(lines):
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                raise ValueError(f"journal {self.path}: corrupt line {i + 1}")
        return out

    def append(self, event: Event) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")
            f.flush()
            os.fsync(f.fileno())

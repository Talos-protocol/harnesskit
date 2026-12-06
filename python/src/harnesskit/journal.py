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
        with open(self.path, encoding="utf-8") as f:
            lines = [l for l in f.read().split("\n") if l.strip()]
        out: list[Event] = []
        for i, line in enumerate(lines):
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                if i == len(lines) - 1:  # torn final write: the event never happened
                    break
                raise ValueError(f"journal {self.path}: corrupt line {i + 1}")
        return out

    def append(self, event: Event) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")
            f.flush()
            os.fsync(f.fileno())

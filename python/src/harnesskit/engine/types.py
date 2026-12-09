"""Shapes of engine results, as ``TypedDict``s. Field names match the wire: snake_case."""

from __future__ import annotations

from typing import Any, Literal, NotRequired, TypedDict

MemoryKind = Literal["fact", "event", "preference", "procedure", "episode", "note", "message"]
MemoryStatus = Literal["active", "proposed", "quarantined", "retired", "forgotten"]


class UnitHit(TypedDict):
    id: str
    path: str
    kind: Literal["module", "class", "function", "method"]
    qualname: str
    start_line: int
    end_line: int
    signature: str
    hash: str
    doc: NotRequired[str]
    score: NotRequired[float]
    sources: NotRequired[dict[str, int]]


class FileHit(TypedDict):
    path: str
    score: float
    is_test: bool
    sources: dict[str, int]


class LocateResult(TypedDict):
    engine_version: str
    index_hash: str
    mentions: list[str]
    files: list[FileHit]
    units: list[UnitHit]


class ExpandHit(TypedDict):
    unit: UnitHit
    via: str
    edge: str
    direction: Literal["in", "out"]
    hops: int


class SliceResult(TypedDict):
    id: str
    path: str
    form: str
    start_line: int
    end_line: int
    text: str
    tokens: int
    truncated: bool
    stale: bool
    index_hash: str


class MapResult(TypedDict):
    engine_version: str
    index_hash: str
    text: str
    units: list[str]
    tokens: int
    truncated: bool


RefreshReport = dict[str, Any]
CodeStats = dict[str, Any]


class Provenance(TypedDict):
    run_id: str
    source: Literal["agent", "human", "consolidation", "import"]
    evidence: NotRequired[list[str]]
    untrusted: NotRequired[bool]


class Anchor(TypedDict):
    path: str
    unit: NotRequired[str]
    hash: NotRequired[str]


class Draft(TypedDict):
    kind: MemoryKind
    text: str
    title: NotRequired[str]
    detail: NotRequired[str]
    key: NotRequired[str]
    scope: NotRequired[str]
    entities: NotRequired[list[str]]
    tags: NotRequired[list[str]]
    session: NotRequired[str]
    valid_from: NotRequired[str]
    valid_to: NotRequired[str]
    expires_at: NotRequired[str]
    anchors: NotRequired[list[Anchor | str]]
    provenance: NotRequired[Provenance]


class SnapshotRef(TypedDict):
    seq: int
    head: str


class WriteResult(TypedDict):
    status: Literal["added", "proposed", "quarantined", "merged", "rejected"]
    id: NotRequired[str]
    supersedes: NotRequired[list[str]]
    superseded_by: NotRequired[str]
    reasons: NotRequired[list[str]]


class WriteReport(TypedDict):
    results: list[WriteResult]
    snapshot: SnapshotRef


class MemoryHit(TypedDict):
    id: str
    kind: MemoryKind
    scope: str
    status: MemoryStatus
    text: str
    recorded_at: str
    stale: bool
    runs: list[str]
    sources: list[str]
    provenance: list[Provenance]
    untrusted: bool
    helpful: int
    harmful: int
    key: NotRequired[str]
    title: NotRequired[str]
    detail: NotRequired[str]
    entities: NotRequired[list[str]]
    tags: NotRequired[list[str]]
    session: NotRequired[str]
    valid_from: NotRequired[str]
    valid_to: NotRequired[str]
    expires_at: NotRequired[str]
    superseded_by: NotRequired[str]
    anchors: NotRequired[list[Anchor]]
    stale_anchors: NotRequired[list[str]]
    moved: NotRequired[list[list[str]]]
    flags: NotRequired[list[str]]
    score: NotRequired[float]
    ranks: NotRequired[dict[str, int]]


class SessionHit(TypedDict):
    session: str
    scope: str
    score: float
    items: list[str]
    when: NotRequired[str]


class SearchResult(TypedDict):
    snapshot: SnapshotRef
    hits: list[MemoryHit]
    mentions: list[str]
    sessions: NotRequired[list[SessionHit]]
    window: NotRequired[list[str]]


class PackResult(TypedDict):
    snapshot: SnapshotRef
    text: str
    items: list[str]
    tokens: int
    truncated: bool


class Timeline(TypedDict):
    snapshot: SnapshotRef
    entries: list[MemoryHit]


class ForgetReport(TypedDict):
    forgotten: list[str]
    snapshot: SnapshotRef


class ConsolidationReport(TypedDict):
    expired: list[str]
    promoted: list[str]
    unreviewed: list[str]
    harmful: list[str]
    reanchored: list[str]
    stale: list[str]
    snapshot: NotRequired[SnapshotRef]


MemoryStats = dict[str, Any]


class ContextPack(TypedDict):
    text: str
    tokens: int
    code: MapResult
    memory: PackResult


WorkspaceStats = dict[str, Any]

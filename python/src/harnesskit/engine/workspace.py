"""The workspace: code context and project memory for one directory.

.. code-block:: python

    from harnesskit.engine import open_workspace

    with open_workspace("/path/to/repo", run_id="run-42") as ws:
        pack = ws.context.pack("Refunds are charged twice when a discount applies")
        hits = ws.memory.search("how do we run the billing tests")
        ws.memory.remember({"kind": "procedure", "text": "Run make test-billing before submitting."})

Opening starts the engine process (milliseconds); code is indexed on the first code call and
memory loaded on the first memory call. Workspaces opened on the same root in one process share
one engine process, which stops when the last of them is closed (or when the interpreter exits).
Every method is thread-safe. :class:`AsyncWorkspace` offers the same API for asyncio.
"""

from __future__ import annotations

import asyncio
import functools
import os
import threading
from datetime import datetime
from typing import Any, Iterable, Literal, Mapping, Sequence

from ._binary import resolve_engine_binary
from ._transport import EngineTransport
from .errors import EngineError, ErrorCode
from .types import (
    CodeStats,
    ConsolidationReport,
    ContextPack,
    Draft,
    ExpandHit,
    ForgetReport,
    LocateResult,
    MapResult,
    MemoryHit,
    MemoryStats,
    PackResult,
    RefreshReport,
    SearchResult,
    SliceResult,
    SnapshotRef,
    Timeline,
    UnitHit,
    WorkspaceStats,
    WriteReport,
)

Time = str | datetime | None

_shared: dict[tuple[Any, ...], list[Any]] = {}
_shared_lock = threading.Lock()


def _iso(t: Time) -> str | None:
    if t is None:
        return None
    if isinstance(t, datetime):
        return t.isoformat().replace("+00:00", "Z")
    return t


def _clean(**kw: Any) -> dict[str, Any]:
    return {k: v for k, v in kw.items() if v is not None}


def _anchor(a: Any) -> dict[str, Any]:
    if isinstance(a, str):
        path, sep, _ = a.partition("::")
        return {"path": path, "unit": a} if sep else {"path": a}
    return dict(a)


class CodeApi:
    """Code context: search, outline, definitions, relations and source."""

    def __init__(self, t: EngineTransport) -> None:
        self._t = t

    def locate(self, query: str, *, max_files: int | None = None, max_units: int | None = None) -> LocateResult:
        """Rank the files and units a task, issue, question or stack trace is about."""
        return self._t.request("code.locate", _clean(query=query, max_files=max_files, max_units=max_units))

    def outline(self, *, budget_tokens: int | None = None) -> MapResult:
        """A query-free outline (``path: Name, other_name``, non-test files first) within a token budget."""
        return self._t.request("code.outline", _clean(budget_tokens=budget_tokens))

    def map(self, query: str, *, budget_tokens: int | None = None) -> MapResult:
        """A ranked outline (``path``, then ``line: signature``) within a token budget."""
        return self._t.request("code.map", _clean(query=query, budget_tokens=budget_tokens))

    def symbol(self, name: str, *, limit: int | None = None) -> list[UnitHit]:
        """Definitions by bare name, qualname, dotted path or unit id."""
        return self._t.request("code.symbol", _clean(name=name, limit=limit))["units"]

    def expand(
        self,
        ids: str | Sequence[str],
        *,
        edges: Sequence[str] | None = None,
        direction: Literal["in", "out", "both"] | None = None,
        hops: int | None = None,
        limit: int | None = None,
    ) -> list[ExpandHit]:
        """Units related to ``ids`` by calls, imports, inheritance or containment."""
        ids_list = [ids] if isinstance(ids, str) else list(ids)
        params = _clean(ids=ids_list, edges=list(edges) if edges else None, direction=direction, hops=hops, limit=limit)
        return self._t.request("code.expand", params)["hits"]

    def slice(self, id: str, *, form: str | None = None, max_tokens: int | None = None) -> SliceResult:
        """A unit's text: ``signature``, ``skeleton``, ``body`` (default) or the whole ``file``."""
        return self._t.request("code.slice", _clean(id=id, form=form, max_tokens=max_tokens))

    def units_at(self, path: str, ranges: Iterable[tuple[int, int]]) -> list[UnitHit]:
        """The innermost units covering 1-based inclusive line ranges (diff hunks, stack frames)."""
        return self._t.request("code.units_at", {"path": path, "ranges": [list(r) for r in ranges]})["units"]

    def refresh(self) -> RefreshReport:
        """Re-index changed files now (queries also do this on their own)."""
        return self._t.request("code.refresh")

    def stats(self) -> CodeStats:
        return self._t.request("code.stats")


class MemoryApi:
    """Project memory: gated writes, hybrid search, timelines, review and forgetting."""

    def __init__(self, t: EngineTransport, provenance: Mapping[str, Any]) -> None:
        self._t = t
        self._prov = dict(provenance)

    def remember(self, drafts: Draft | Mapping[str, Any] | Sequence[Mapping[str, Any]], *, now: Time = None) -> WriteReport:
        """Write memories through the gate in one durable batch. Drafts without provenance get the
        workspace's. Anchors may be unit ids or paths; their hashes are filled in from the code."""
        items = [drafts] if isinstance(drafts, Mapping) else list(drafts)
        out = []
        for d in items:
            x = dict(d)
            if "anchors" in x and x["anchors"] is not None:
                x["anchors"] = [_anchor(a) for a in x["anchors"]]
            x.setdefault("provenance", dict(self._prov))
            out.append(x)
        return self._t.request("memory.remember", _clean(drafts=out, now=_iso(now)))

    @staticmethod
    def _search(query: str, kw: dict[str, Any]) -> dict[str, Any]:
        kw = dict(kw)
        kw["now"] = _iso(kw.get("now"))
        return _clean(query=query, **kw)

    def search(
        self,
        query: str,
        *,
        k: int | None = None,
        scopes: Sequence[str] | None = None,
        kinds: Sequence[str] | None = None,
        anchors: Sequence[str] | None = None,
        tags: Sequence[str] | None = None,
        session: str | None = None,
        include_history: bool | None = None,
        include_proposed: bool | None = None,
        exclude_stale: bool | None = None,
        include_detail: bool | None = None,
        group_by_session: bool | None = None,
        now: Time = None,
        as_of: int | None = None,
    ) -> SearchResult:
        """Memories relevant to a question, best first; current values only unless asked."""
        kw = dict(locals())
        del kw["self"], kw["query"]
        for name in ("scopes", "kinds", "anchors", "tags"):
            if kw[name] is not None:
                kw[name] = list(kw[name])
        return self._t.request("memory.search", self._search(query, kw))

    def pack(self, query: str, *, budget_tokens: int | None = None, **search: Any) -> PackResult:
        """The search rendered as a prompt-ready block within a token budget."""
        params = self._search(query, search)
        if budget_tokens is not None:
            params["budget_tokens"] = budget_tokens
        return self._t.request("memory.pack", params)

    def get(self, ids: str | Sequence[str], *, as_of: int | None = None) -> list[MemoryHit]:
        """Items by id, with their detail (as of log position ``as_of`` when given)."""
        return self._t.request("memory.get", _clean(ids=[ids] if isinstance(ids, str) else list(ids), as_of=as_of))["items"]

    def timeline(
        self, *, key: str | None = None, entity: str | None = None, session: str | None = None, scope: str | None = None, limit: int | None = None
    ) -> Timeline:
        """Every value a key has had, or every memory about an entity or in a session, oldest first."""
        return self._t.request("memory.timeline", _clean(key=key, entity=entity, session=session, scope=scope, limit=limit))

    def list(
        self,
        *,
        scope: str | None = None,
        kinds: Sequence[str] | None = None,
        statuses: Sequence[str] | None = None,
        after_seq: int | None = None,
        tags: Sequence[str] | None = None,
        any_tags: Sequence[str] | None = None,
        order: Literal["newest", "feedback"] | None = None,
        as_of: int | None = None,
        limit: int | None = None,
        include_detail: bool | None = None,
    ) -> list[MemoryHit]:
        """Items by status, kind, scope or tags, newest first or by feedback (review queues,
        audits, playbooks)."""
        params = _clean(
            scope=scope,
            kinds=list(kinds) if kinds else None,
            statuses=list(statuses) if statuses else None,
            after_seq=after_seq,
            tags=list(tags) if tags else None,
            any_tags=list(any_tags) if any_tags else None,
            order=order,
            as_of=as_of,
            limit=limit,
            include_detail=include_detail,
        )
        return self._t.request("memory.list", params)["items"]

    def feedback(self, id: str, helpful: bool, *, run_id: str | None = None, now: Time = None) -> SnapshotRef:
        """Report whether a recalled memory helped this run."""
        params = _clean(id=id, helpful=helpful, run_id=run_id or self._prov["run_id"], now=_iso(now))
        return self._t.request("memory.feedback", params)["snapshot"]

    def review(self, id: str, accept: bool, *, reason: str | None = None, now: Time = None) -> SnapshotRef:
        """Accept or reject a proposed or quarantined item."""
        return self._t.request("memory.review", _clean(id=id, accept=accept, reason=reason, now=_iso(now)))["snapshot"]

    def forget(
        self,
        *,
        ids: Sequence[str] | None = None,
        scope: str | None = None,
        key: str | None = None,
        session: str | None = None,
        reason: str | None = None,
        now: Time = None,
    ) -> ForgetReport:
        """Forget items: their text leaves memory and the disk. Selectors combine with AND."""
        params = _clean(ids=list(ids) if ids else None, scope=scope, key=key, session=session, reason=reason, now=_iso(now))
        return self._t.request("memory.forget", params)

    def consolidate(self, *, now: Time = None) -> ConsolidationReport:
        """Expire, promote, retire and re-anchor."""
        return self._t.request("memory.consolidate", _clean(now=_iso(now)))

    def compact(self) -> MemoryStats:
        """Fold the log into a new snapshot now."""
        return self._t.request("memory.compact")

    def stats(self) -> MemoryStats:
        return self._t.request("memory.stats")

    def snapshot(self) -> SnapshotRef:
        """The current log position, to pin reads at (``as_of``)."""
        return self.stats()["snapshot"]


class EvidenceApi:
    """The evidence engine (doc 24): a named text collection with an entity graph, multi-hop
    search, bridges to the next hop, the requirement register and context packs."""

    def __init__(self, t: EngineTransport) -> None:
        self._t = t

    def add(self, collection: str, docs: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        """Add documents ``{url, title, text, kind?}``; a url already present is skipped."""
        return self._t.request("evidence.add", {"collection": collection, "docs": [_clean(url=d["url"], title=d.get("title", ""), text=d["text"], kind=d.get("kind")) for d in docs]})

    def search(self, collection: str, query: str, *, carry: Sequence[str] | None = None, seeds: Sequence[str] | None = None, k: int | None = None, unread_only: bool | None = None) -> list[dict[str, Any]]:
        """BM25 fused with a PageRank walk from the query's entities, ``carry`` (answers of earlier hops) and ``seeds``."""
        params = _clean(collection=collection, query=query, carry=list(carry) if carry else None, seeds=list(seeds) if seeds else None, k=k, unread_only=unread_only)
        return self._t.request("evidence.search", params)["hits"]

    def read(self, collection: str, refs: Sequence[str]) -> list[dict[str, Any]]:
        """Mark passages (ids) or documents (urls) read and return them."""
        return self._t.request("evidence.read", {"collection": collection, "refs": list(refs)})["passages"]

    def bridges(self, collection: str, from_: Sequence[str], *, focus: str | None = None, k: int | None = None) -> list[dict[str, Any]]:
        """Unread passages sharing an entity with ``from_``, fused with relevance to ``focus``."""
        return self._t.request("evidence.bridges", _clean(collection=collection, **{"from": list(from_)}, focus=focus, k=k))["hits"]

    def register(self, register: Mapping[str, Any], op: Mapping[str, Any] | None = None, *, collection: str | None = None) -> dict[str, Any]:
        """Apply ``op`` to a requirement register (pure; returns ``{register, next}``). With a
        collection, cited evidence must exist there and have been read."""
        return self._t.request("evidence.register", _clean(register=dict(register), op=dict(op) if op else None, collection=collection))

    def pack(self, collection: str, register: Mapping[str, Any], *, budget_tokens: int | None = None) -> dict[str, Any]:
        return self._t.request("evidence.pack", _clean(collection=collection, register=dict(register), budget_tokens=budget_tokens))

    def stats(self, collection: str) -> dict[str, Any]:
        return self._t.request("evidence.stats", {"collection": collection})

    def drop(self, collection: str) -> bool:
        return self._t.request("evidence.drop", {"collection": collection})["dropped"]


class ContextApi:
    """Code and memory together."""

    def __init__(self, t: EngineTransport) -> None:
        self._t = t

    def pack(
        self,
        task: str,
        *,
        budget_tokens: int | None = None,
        code_share: float | None = None,
        scopes: Sequence[str] | None = None,
        now: Time = None,
        as_of: int | None = None,
    ) -> ContextPack:
        """Everything known about a task in one budget: a ranked code outline, then memories about
        the task and about that code, flagged when their code changed since."""
        params = _clean(
            task=task,
            budget_tokens=budget_tokens,
            code_share=code_share,
            scopes=list(scopes) if scopes else None,
            now=_iso(now),
            as_of=as_of,
        )
        return self._t.request("context.pack", params)


class Workspace:
    """Code context and project memory for one directory. Use as a context manager or call
    :meth:`close`."""

    def __init__(self, root: str, key: tuple[Any, ...], entry: list[Any], provenance: Mapping[str, Any]) -> None:
        self.root = root
        self._key = key
        self._entry = entry
        t: EngineTransport = entry[0]
        self.code = CodeApi(t)
        self.memory = MemoryApi(t, provenance)
        self.context = ContextApi(t)
        self.evidence = EvidenceApi(t)
        self._closed = False

    @property
    def _transport(self) -> EngineTransport:
        return self._entry[0]

    def stats(self) -> WorkspaceStats:
        """Code and memory stats (opens both engines)."""
        return self._transport.request("stats")

    def info(self) -> dict[str, Any]:
        """Protocol and versions of the running engine."""
        self._transport.request("memory.stats")
        return dict(self._transport.info or {})

    def close(self) -> None:
        """Release this handle; the engine stops when the last handle on the root is closed."""
        if self._closed:
            return
        self._closed = True
        with _shared_lock:
            self._entry[1] -= 1
            last = self._entry[1] <= 0
            if last:
                _shared.pop(self._key, None)
        if last:
            self._transport.close()

    def __enter__(self) -> "Workspace":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


def open_workspace(
    root: str | os.PathLike[str] = ".",
    *,
    persist: bool = True,
    run_id: str = "local",
    source: str = "agent",
    threads: int | None = None,
    max_file_bytes: int | None = None,
    refresh_interval_ms: int | None = None,
    timeout: float | None = 120.0,
    binary: str | None = None,
) -> Workspace:
    """Open the workspace at ``root``.

    ``run_id`` and ``source`` are stamped on memories written without their own provenance.
    ``refresh_interval_ms`` is the minimum time between automatic re-indexing before code queries
    (default 1000). ``binary`` overrides the engine binary (found automatically otherwise).
    """
    root_s = os.path.abspath(os.fspath(root))
    key = (root_s, persist, threads, max_file_bytes, refresh_interval_ms, binary)
    with _shared_lock:
        entry = _shared.get(key)
        if entry is None:
            init = _clean(
                root=root_s,
                persist=persist,
                threads=threads,
                max_file_bytes=max_file_bytes,
                refresh_interval_ms=refresh_interval_ms,
                client={"name": "harnesskit-python"},
            )
            t = EngineTransport(binary or resolve_engine_binary(), ["serve", "--root", root_s], init, timeout)
            entry = [t, 0]
            _shared[key] = entry
        entry[1] += 1
    ws = Workspace(root_s, key, entry, {"run_id": run_id, "source": source, "evidence": []})
    try:
        # Start now so a bad root or a missing binary fails here, not on first use.
        ws._transport.request("memory.stats")
    except EngineError:
        ws.close()
        raise
    return ws


class _AsyncNamespace:
    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def __getattr__(self, name: str) -> Any:
        fn = getattr(self._inner, name)
        if not callable(fn):
            return fn

        @functools.wraps(fn)
        async def call(*args: Any, **kw: Any) -> Any:
            return await asyncio.to_thread(fn, *args, **kw)

        return call


class AsyncWorkspace:
    """The :class:`Workspace` API for asyncio: every method is awaitable and runs off the event
    loop. Open with :func:`open_workspace_async` and use as ``async with``."""

    def __init__(self, ws: Workspace) -> None:
        self._ws = ws
        self.root = ws.root
        self.code = _AsyncNamespace(ws.code)
        self.memory = _AsyncNamespace(ws.memory)
        self.context = _AsyncNamespace(ws.context)
        self.evidence = _AsyncNamespace(ws.evidence)

    async def stats(self) -> WorkspaceStats:
        return await asyncio.to_thread(self._ws.stats)

    async def close(self) -> None:
        await asyncio.to_thread(self._ws.close)

    async def __aenter__(self) -> "AsyncWorkspace":
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()


async def open_workspace_async(root: str | os.PathLike[str] = ".", **kw: Any) -> AsyncWorkspace:
    """:func:`open_workspace` for asyncio."""
    ws = await asyncio.to_thread(functools.partial(open_workspace, root, **kw))
    return AsyncWorkspace(ws)


__all__ = [
    "AsyncWorkspace",
    "CodeApi",
    "ContextApi",
    "EngineError",
    "ErrorCode",
    "MemoryApi",
    "Workspace",
    "open_workspace",
    "open_workspace_async",
]

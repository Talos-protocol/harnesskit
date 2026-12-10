"""HarnessKit harnesses from Python, on the Rust engine.

The engine (loop, context, checks, hooks, skills, shared memory, journal, sandbox) runs in Rust;
Python supplies what you want to write in Python: tools, checks, hooks, context, where the result
lands, a memory store, even the model call. The project's ``harnesskit.toml`` (model, skills,
policy, hooks, memory) applies here as in every agent. ::

    from harnesskit.harness import Harness

    h = Harness("analyze", root="data/", model="openai-compatible:ollama/qwen3:8b")

    @h.tool(read_only=True)
    def fx_rate(currency: str) -> str:
        "The exchange rate from a currency to EUR."
        return "1 USD = 0.92 EUR"

    @h.check()
    def mentions_currency(submission):
        return "USD" in submission["answer"] or "Say which currency the amount is in."

    @h.hook("before_tool", tools=["data_sql"])
    def paid_only(call, event):
        if "status" not in call["input"]["query"]:
            return {"deny": "Totals must filter on status."}

    result = h.run("What is the total amount of paid orders?")

A run is a co-iterator: :meth:`Harness.start` returns a :class:`Session` whose
:meth:`Session.effects` generator yields what the engine needs and takes the answer through
``send``. :meth:`Harness.run` is that loop with the handlers you registered.

The engine runs in this process when the native extension is installed, else in an
``harnesskit serve`` child process; both speak the same messages (``transport=``).
"""

from __future__ import annotations

import asyncio
import inspect
import json
import typing
from typing import Any, Callable, Generator

from ._transport import PROTOCOL, NativeDriver, ProcessDriver, driver_for, native_available
from .errors import HarnessError, ModelError

__all__ = ["Harness", "Session", "HarnessError", "ModelError", "tool_call", "text_reply", "PROTOCOL", "native_available"]

_JSON_TYPES = {str: "string", int: "integer", float: "number", bool: "boolean", list: "array", dict: "object"}


def _schema_of(fn: Callable[..., Any]) -> dict[str, Any]:
    """A JSON schema from a function's signature and type hints."""
    sig = inspect.signature(fn)
    try:
        hints = typing.get_type_hints(fn)
    except Exception:
        hints = {}
    props: dict[str, Any] = {}
    required: list[str] = []
    for name, p in sig.parameters.items():
        if p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD):
            continue
        hint = hints.get(name, str)
        origin = typing.get_origin(hint) or hint
        if origin is typing.Union:
            args = [a for a in typing.get_args(hint) if a is not type(None)]
            origin = typing.get_origin(args[0]) or args[0] if args else str
        props[name] = {"type": _JSON_TYPES.get(origin, "string")}
        if p.default is p.empty:
            required.append(name)
    return {"type": "object", "properties": props, "required": required, "additionalProperties": False}


def _tool_reply(out: Any) -> Any:
    return out if isinstance(out, (str, dict)) or out is None else json.dumps(out, default=str)


def tool_call(name: str, input: dict[str, Any], id: str = "call_1", text: str = "") -> dict[str, Any]:
    """A host model reply that calls a tool (for model functions and tests)."""
    parts: list[dict[str, Any]] = [{"type": "text", "text": text}] if text else []
    parts.append({"type": "tool_call", "id": id, "name": name, "input": input})
    return {"message": {"role": "assistant", "parts": parts}, "stop": "tool_use", "usage": {"input_tokens": 0, "output_tokens": 0}, "model": ""}


def text_reply(text: str) -> dict[str, Any]:
    """A host model reply with text only."""
    return {"message": {"role": "assistant", "parts": [{"type": "text", "text": text}]}, "stop": "end_turn", "usage": {"input_tokens": 0, "output_tokens": 0}, "model": ""}


class Session:
    """One run. Step it with :meth:`next`, or iterate :meth:`effects` and ``send`` replies."""

    def __init__(self, driver: NativeDriver | ProcessDriver) -> None:
        self._d = driver
        self._started = False
        self.result: dict[str, Any] | None = None

    def next(self, reply: Any = None) -> dict[str, Any]:
        """Answer the pending effect and return the next one (the first call takes no reply)."""
        first = not self._started
        self._started = True
        effect = self._d.next(reply, first=first)
        if effect.get("kind") == "done":
            self.result = effect["result"]
        return effect

    def effects(self) -> Generator[dict[str, Any], Any, dict[str, Any]]:
        """Yield effects until the run ends; ``send`` each reply. Returns the result.

        Raises :class:`HarnessError` when the engine reports an error.
        """
        effect = self.next()
        while True:
            kind = effect.get("kind")
            if kind == "done":
                return effect["result"]
            if kind == "error":
                raise HarnessError(effect.get("message", "engine error"))
            reply = yield effect
            effect = self.next(reply)

    def cancel(self) -> None:
        """Stop the run at the next step boundary; keep answering effects until it ends."""
        self._d.cancel()

    def close(self) -> None:
        self._d.close()

    def __enter__(self) -> "Session":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


class Harness:
    """A harness (a preset, a spec file, or an inline spec) and the Python parts you add to it.

    ``harness``: a preset (``solve``, ``locate``, ``answer``, ``analyze``, ``bare``), the path of
    a spec file, or a spec as a dict (default: the project's). ``model``: ``"<provider>:<model>"``
    for the engine's own adapters (default: the project's), or register a function with
    :meth:`model`. ``skills``: skill folders besides the project's. ``memory``: ``"shared"`` (the
    project's store and board, the default), ``"run"`` or ``"off"``. Other keyword arguments go
    into the launch spec (``advisor``, ``plan``, ``review``, ``sandbox``, ``max_steps``, ``run_id``,
    ``seed``, ``trace``, ``corpus``, ``profile``, ``agent``, ``project``, ``hooks=False`` to run
    without the project's hooks).
    """

    def __init__(self, harness: str | dict[str, Any] | None = None, *, root: str = ".", model: str | None = None, transport: str | None = None, skills: list[str] | None = None, **options: Any) -> None:
        self._harness = harness
        self._root = str(root)
        self._model_ref = model
        self._transport = transport
        self._profile = options.pop("profile", None)
        if skills:
            options["skills"] = [str(x) for x in skills]
        self._options = options
        self._tools: dict[str, tuple[dict[str, Any], Callable[..., Any]]] = {}
        self._checks: dict[str, tuple[dict[str, Any], Callable[..., Any]]] = {}
        self._providers: dict[str, Callable[..., Any]] = {}
        self._land: Callable[..., Any] | None = None
        self._model_fn: Callable[..., Any] | None = None
        self._memory: tuple[Callable[..., Any], Callable[..., Any]] | None = None
        self._hooks: dict[str, tuple[dict[str, Any], Callable[..., Any]]] = {}
        self.on_event: Callable[[dict[str, Any]], Any] | None = None

    # -- registering the Python parts ----------------------------------------------------------

    def tool(self, name: str | None = None, *, description: str | None = None, schema: dict[str, Any] | None = None, read_only: bool = False, touches: dict[str, str] | None = None) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        """Register a tool. Its arguments come as keyword arguments; return a string (or a dict).
        ``touches={"arg": "path", "mode": "read" | "write"}`` lets the engine drop stale results."""

        def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
            n = name or fn.__name__
            decl: dict[str, Any] = {"name": n, "description": description or inspect.getdoc(fn) or n, "input_schema": schema or _schema_of(fn), "read_only": read_only}
            if touches:
                decl["touches"] = touches
            self._tools[n] = (decl, fn)
            return fn

        return deco

    def check(self, id: str | None = None, *, hard: bool = False) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        """Register a check on the submission. Return True to pass, or a string (the feedback).
        Mark it ``hard`` only when its evidence is objective: a hard failure blocks acceptance."""

        def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
            i = id or fn.__name__
            self._checks[i] = ({"id": i, "hard": hard}, fn)
            return fn

        return deco

    def provider(self, name: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        """Register context computed before the model starts: ``fn(task, budget_tokens) -> str | None``."""

        def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
            self._providers[name] = fn
            return fn

        return deco

    def land(self, fn: Callable[..., Any]) -> Callable[..., Any]:
        """Register where the result goes: ``fn(submission, support, landed)``; its return is recorded."""
        self._land = fn
        return fn

    def model(self, fn: Callable[..., Any]) -> Callable[..., Any]:
        """Make the model calls yourself: ``fn(request, role) -> step result`` (see :func:`tool_call`).
        Raise :class:`ModelError` to say how a call failed."""
        self._model_fn = fn
        return fn

    def memory_store(self, recall: Callable[[str, int], list[str]], remember: Callable[[dict[str, Any]], Any]) -> None:
        """Keep long-term memory in your own store."""
        self._memory = (recall, remember)

    def hook(self, event: str | list[str], *, tools: list[str] | None = None, fail_closed: bool = False, id: str | None = None) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        """Run a function at a point of the run: ``run_start``, ``before_model``, ``after_model``,
        ``before_tool``, ``after_tool``, ``before_submit``, ``after_check``, ``on_stuck``, ``run_end``.

        It is called as ``fn(payload, event)``. Return nothing for no decision; a string to refuse
        (for ``after_tool``: the replacement output); or a dict with ``deny`` / ``feedback`` (refuse
        with a reason), ``input`` (a rewritten tool input or submission), ``output``, ``context``
        (text for the model) or ``stop``. It runs after the project's own hooks; its decision is
        journaled, so a replay gives the same answer without calling it. A hook that raises is
        skipped unless ``fail_closed``."""
        events = [event] if isinstance(event, str) else list(event)

        def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
            i = id or f"{fn.__name__}#{len(self._hooks) + 1}"
            self._hooks[i] = ({"id": i, "events": events, "tools": list(tools or []), "fail_closed": fail_closed}, fn)
            return fn

        return deco

    # -- the launch spec ----------------------------------------------------------------------

    def spec(self, task: str) -> dict[str, Any]:
        model: Any = None
        if self._model_fn is not None:
            model = {"ref": self._model_ref or "host", "host": True}
            if self._profile:
                model["profile"] = self._profile
        elif self._model_ref:
            model = {"ref": self._model_ref, "profile": self._profile} if self._profile else self._model_ref
        host: dict[str, Any] = {
            "tools": [d for d, _ in self._tools.values()],
            "checks": [d for d, _ in self._checks.values()],
            "providers": list(self._providers),
            "land": self._land is not None,
            "hooks": [d for d, _ in self._hooks.values()],
        }
        # The model and the harness default to the project's (harnesskit.toml).
        spec: dict[str, Any] = {"protocol": PROTOCOL, "root": self._root, "task": task, "host": host, **self._options}
        if model is not None:
            spec["model"] = model
        if self._harness is not None:
            spec["harness"] = self._harness
        if self._memory is not None:
            spec.setdefault("memory", "host")
        if self.on_event is not None:
            spec["progress"] = True
        return spec

    def start(self, task: str) -> Session:
        """Start a run and step it yourself."""
        return Session(driver_for(self.spec(task), self._transport))

    # -- running ------------------------------------------------------------------------------

    def answer(self, effect: dict[str, Any]) -> Any:
        """The reply to one effect, from the registered handlers. Never raises: a failing
        handler becomes an error the engine knows how to treat."""
        kind = effect.get("kind")
        try:
            if kind == "tool":
                _, fn = self._tools[effect["name"]]
                out = fn(**(effect.get("input") or {}))
                return out if inspect.isawaitable(out) else _tool_reply(out)
            if kind == "check":
                _, fn = self._checks[effect["id"]]
                return fn(effect["submission"])
            if kind == "provide":
                return self._providers[effect["name"]](effect["task"], effect["budget_tokens"])
            if kind == "land":
                assert self._land is not None
                return self._land(effect["submission"], effect["support"], effect.get("landed"))
            if kind == "model":
                assert self._model_fn is not None
                r = self._model_fn(effect["request"], effect["role"])
                return r if inspect.isawaitable(r) else {"result": r}
            if kind == "recall":
                assert self._memory is not None
                return list(self._memory[0](effect["query"], effect["k"]))
            if kind == "remember":
                assert self._memory is not None
                self._memory[1](effect["lesson"])
                return None
            if kind == "event":
                if self.on_event is not None:
                    self.on_event(effect["event"])
                return None
            if kind == "hook":
                entry = self._hooks.get(effect["id"])
                if entry is None:
                    return None
                out = entry[1](effect.get("payload") or {}, effect["event"])
                return out
        except ModelError as e:
            return e.to_reply()
        except Exception as e:  # the engine turns these into a tool error, an inconclusive check, a failed model call
            message = f"{type(e).__name__}: {e}"
            return {"error": {"kind": "fatal", "message": message}} if kind == "model" else {"error": message}
        return None

    def run(self, task: str) -> dict[str, Any]:
        """Run to the end and return the result (``outcome``, ``support``, ``submission``, ``landed``, usage…)."""
        with self.start(task) as s:
            gen = s.effects()
            try:
                effect = next(gen)
                while True:
                    reply = self.answer(effect)
                    if inspect.isawaitable(reply):
                        if hasattr(reply, "close"):
                            reply.close()
                        raise HarnessError(f"the {effect['kind']} handler is a coroutine function: use run_async")
                    effect = gen.send(reply)
            except StopIteration as stop:
                return stop.value

    async def run_async(self, task: str) -> dict[str, Any]:
        """:meth:`run` for asyncio: the engine waits in a worker thread, and handlers may be coroutines."""
        s = self.start(task)
        try:
            effect = await asyncio.to_thread(s.next)
            while effect.get("kind") not in ("done", "error"):
                reply = self.answer(effect)
                if inspect.isawaitable(reply):
                    try:
                        reply = await reply
                    except ModelError as e:
                        reply = e.to_reply()
                    except Exception as e:
                        message = f"{type(e).__name__}: {e}"
                        reply = {"error": {"kind": "fatal", "message": message}} if effect["kind"] == "model" else {"error": message}
                    if effect["kind"] == "model" and isinstance(reply, dict) and "error" not in reply:
                        reply = {"result": reply}
                    elif effect["kind"] == "tool" and not (isinstance(reply, dict) and "error" in reply):
                        reply = _tool_reply(reply)
                effect = await asyncio.to_thread(s.next, reply)
            if effect["kind"] == "error":
                raise HarnessError(effect.get("message", "engine error"))
            return effect["result"]
        finally:
            s.close()

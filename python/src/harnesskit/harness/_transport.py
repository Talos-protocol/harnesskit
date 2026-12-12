"""How effects travel between this process and the engine.

Two drivers with one interface (``next(reply) -> effect``, ``cancel()``, ``close()``):

- :class:`NativeDriver`: the engine in this process (the ``hk_harness_native`` extension,
  PyO3; installed by the ``harnesskit-harness-native`` wheel or ``python/scripts/build_native.py``).
- :class:`ProcessDriver`: the engine in a child process (``hk-harness serve``, JSON-RPC on
  stdio). Isolated: a crash in the engine cannot take this process down. One child serves
  every session of this interpreter; if it dies, waiting calls fail with its stderr and the
  next session starts a new one.
"""

from __future__ import annotations

import atexit
import json
import os
import subprocess
import threading
from collections import deque
from concurrent.futures import Future
from typing import Any

from .errors import HarnessError

PROTOCOL = "hk-harness/1"


def _native_module():
    try:
        from harnesskit import hk_harness_native  # shipped inside the wheel
    except ImportError:
        try:
            import hk_harness_native  # type: ignore[no-redef]  # a separate build
        except ImportError:
            return None
    return hk_harness_native if getattr(hk_harness_native, "PROTOCOL", None) == PROTOCOL else None


def native_available() -> bool:
    return _native_module() is not None


class NativeDriver:
    def __init__(self, spec: dict[str, Any]) -> None:
        native = _native_module()
        if native is None:
            raise HarnessError("the in-process engine is not in this install: reinstall harnesskit-cli from a wheel for your platform, or in a checkout run python/scripts/build_native.py")
        self._s = native.NativeSession(json.dumps(spec))

    def next(self, reply: Any = None, first: bool = False) -> dict[str, Any]:
        return json.loads(self._s.next(None if first else json.dumps(reply)))

    def cancel(self) -> None:
        self._s.cancel()

    def close(self) -> None:
        self._s.close()


class _Server:
    """One ``hk-harness serve`` process, multiplexing requests by id from any thread."""

    def __init__(self, binary: str) -> None:
        self._binary = binary
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._pending: dict[int, Future[Any]] = {}
        self._next_id = 1
        self._stderr: deque[str] = deque(maxlen=100)

    def _ensure(self) -> subprocess.Popen[bytes]:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        proc = subprocess.Popen([self._binary, "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        self._proc = proc
        threading.Thread(target=self._read, args=(proc,), daemon=True, name="hk-harness-reader").start()
        threading.Thread(target=self._read_err, args=(proc,), daemon=True, name="hk-harness-stderr").start()
        return proc

    def _read(self, proc: subprocess.Popen[bytes]) -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            with self._lock:
                fut = self._pending.pop(msg.get("id"), None)
            if fut is None:
                continue
            if "error" in msg:
                fut.set_exception(HarnessError(msg["error"].get("message", "engine error")))
            else:
                fut.set_result(msg.get("result"))
        # The process ended: fail everything still waiting, with what it said.
        with self._lock:
            pending, self._pending = self._pending, {}
        tail = "".join(self._stderr).strip()
        for fut in pending.values():
            fut.set_exception(HarnessError(f"the engine process exited ({proc.poll()})" + (f": {tail[-1500:]}" if tail else "")))

    def _read_err(self, proc: subprocess.Popen[bytes]) -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            self._stderr.append(line.decode("utf-8", "replace"))

    def request(self, method: str, params: Any) -> Any:
        with self._lock:
            proc = self._ensure()
            rid = self._next_id
            self._next_id += 1
            fut: Future[Any] = Future()
            self._pending[rid] = fut
            try:
                assert proc.stdin is not None
                proc.stdin.write((json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n").encode())
            except OSError as e:
                self._pending.pop(rid, None)
                raise HarnessError(f"the engine process is gone: {e}") from e
        return fut.result()

    def close(self) -> None:
        with self._lock:
            proc, self._proc = self._proc, None
        if proc is not None and proc.poll() is None:
            try:
                assert proc.stdin is not None
                proc.stdin.close()
                proc.wait(timeout=5)
            except Exception:
                proc.kill()


_servers: dict[str, _Server] = {}
_servers_lock = threading.Lock()


@atexit.register
def _close_servers() -> None:
    for s in list(_servers.values()):
        s.close()


def _server() -> _Server:
    from ._binary import resolve_harness_binary

    binary = resolve_harness_binary()
    with _servers_lock:
        if binary not in _servers:
            _servers[binary] = _Server(binary)
        return _servers[binary]


class ProcessDriver:
    def __init__(self, spec: dict[str, Any]) -> None:
        self._srv = _server()
        self._spec = spec
        self._session: int | None = None

    def next(self, reply: Any = None, first: bool = False) -> dict[str, Any]:
        if first:
            r = self._srv.request("session.start", self._spec)
            self._session = r["session"]
            return r["effect"]
        return self._srv.request("session.next", {"session": self._session, "reply": reply})["effect"]

    def cancel(self) -> None:
        if self._session is not None:
            self._srv.request("session.cancel", {"session": self._session})

    def close(self) -> None:
        if self._session is not None:
            try:
                self._srv.request("session.close", {"session": self._session})
            except HarnessError:
                pass
            self._session = None


def driver_for(spec: dict[str, Any], transport: str | None = None) -> NativeDriver | ProcessDriver:
    choice = transport or os.environ.get("HK_HARNESS_TRANSPORT", "auto")
    if choice == "native" or (choice == "auto" and native_available()):
        return NativeDriver(spec)
    if choice in ("auto", "process"):
        return ProcessDriver(spec)
    raise HarnessError(f"unknown transport {choice!r} (auto, native, process)")

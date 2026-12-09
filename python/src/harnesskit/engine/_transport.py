"""One engine process and the JSON-RPC conversation with it (newline-delimited JSON on stdio).

Thread-safe: requests from any thread are multiplexed by id; a reader thread delivers answers.
If the process dies, pending requests fail with ``ErrorCode.CRASHED`` (with the tail of its
stderr) and the next request starts a fresh process and re-initializes it. Processes are shut
down when the interpreter exits, and exit on their own if this process dies (their stdin closes).
"""

from __future__ import annotations

import atexit
import json
import subprocess
import threading
import weakref
from collections import deque
from concurrent.futures import Future, TimeoutError as FutureTimeout
from typing import Any

from .errors import EngineError, ErrorCode

_STDERR_TAIL = 4000
_live: "weakref.WeakSet[EngineTransport]" = weakref.WeakSet()


@atexit.register
def _close_all() -> None:
    for t in list(_live):
        try:
            t.close(grace=1.0)
        except Exception:
            pass


class EngineTransport:
    def __init__(self, binary: str, args: list[str], init: dict[str, Any], timeout: float | None) -> None:
        self._binary = binary
        self._args = args
        self._init = init
        self._timeout = timeout
        # `_lock` guards pending requests and is held only briefly (the reader thread needs it);
        # `_start_lock` serializes starting the process, which waits for `initialize`.
        self._lock = threading.Lock()
        self._start_lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._pending: dict[int, tuple[str, Future[Any]]] = {}
        self._next_id = 1
        self._stderr: deque[str] = deque(maxlen=200)
        self._closed = False
        self.info: dict[str, Any] | None = None
        self.starts = 0
        _live.add(self)

    # -- process ---------------------------------------------------------------------------------

    def _start(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            return
        try:
            proc = subprocess.Popen(
                [self._binary, *self._args],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
            )
        except OSError as e:
            raise EngineError(ErrorCode.NOT_FOUND, f"cannot start {self._binary}: {e}") from e
        self._proc = proc
        self.starts += 1
        self._stderr.clear()
        threading.Thread(target=self._read_stdout, args=(proc,), name="hk-engine-reader", daemon=True).start()
        threading.Thread(target=self._read_stderr, args=(proc,), name="hk-engine-stderr", daemon=True).start()
        try:
            self.info = self._send("initialize", self._init, self._timeout)
        except EngineError:
            self._kill(proc)
            raise

    def _read_stdout(self, proc: subprocess.Popen[bytes]) -> None:
        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            rid = msg.get("id")
            with self._lock:
                entry = self._pending.pop(rid, None) if isinstance(rid, int) else None
            if entry is None:
                continue
            method, fut = entry
            err = msg.get("error")
            if err:
                fut.set_exception(EngineError(int(err.get("code", ErrorCode.INTERNAL)), str(err.get("message", "")), method))
            else:
                fut.set_result(msg.get("result"))
        proc.wait()
        self._on_exit(proc)

    def _read_stderr(self, proc: subprocess.Popen[bytes]) -> None:
        assert proc.stderr is not None
        for raw in proc.stderr:
            self._stderr.append(raw.decode("utf-8", "replace"))

    def _on_exit(self, proc: subprocess.Popen[bytes]) -> None:
        with self._lock:
            if self._proc is proc:
                self._proc = None
            pending = list(self._pending.values())
            self._pending.clear()
        tail = "".join(self._stderr)[-_STDERR_TAIL:].strip()
        how = f"exited with {proc.returncode}"
        for method, fut in pending:
            if self._closed:
                fut.set_exception(EngineError(ErrorCode.CLOSED, "workspace closed", method))
            else:
                fut.set_exception(EngineError(ErrorCode.CRASHED, f"the engine process {how}" + (f"; stderr: {tail}" if tail else ""), method))

    @staticmethod
    def _kill(proc: subprocess.Popen[bytes]) -> None:
        if proc.poll() is None:
            proc.kill()

    # -- requests --------------------------------------------------------------------------------

    def _send(self, method: str, params: Any, timeout: float | None) -> Any:
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None or proc.stdin is None:
                raise EngineError(ErrorCode.CRASHED, "the engine process is not running", method)
            rid = self._next_id
            self._next_id += 1
            fut: Future[Any] = Future()
            self._pending[rid] = (method, fut)
            data = (json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params if params is not None else {}}) + "\n").encode()
            try:
                proc.stdin.write(data)
                proc.stdin.flush()
            except (BrokenPipeError, OSError):
                self._pending.pop(rid, None)
                raise EngineError(ErrorCode.CRASHED, "the engine process closed its input", method) from None
        try:
            return fut.result(timeout=timeout)
        except FutureTimeout:
            with self._lock:
                self._pending.pop(rid, None)
            # The engine answers in order; a late answer would be misattributed, so restart it.
            self._kill(proc)
            raise EngineError(ErrorCode.TIMEOUT, f"no answer within {timeout} s", method) from None

    def request(self, method: str, params: Any = None, timeout: float | None = None) -> Any:
        """Call a method, starting (or restarting) the engine process when needed."""
        with self._start_lock:
            if self._closed:
                raise EngineError(ErrorCode.CLOSED, "workspace closed", method)
            self._start()
        return self._send(method, params, timeout if timeout is not None else self._timeout)

    def close(self, grace: float = 2.0) -> None:
        """Ask the engine to shut down and wait for it (killing it after ``grace`` seconds)."""
        with self._lock:
            if self._closed:
                return
            proc = self._proc
        if proc is not None and proc.poll() is None:
            try:
                self._send("shutdown", {}, grace)
            except EngineError:
                pass
        with self._lock:
            self._closed = True
        if proc is not None:
            try:
                if proc.stdin:
                    proc.stdin.close()
                proc.wait(timeout=grace)
            except (subprocess.TimeoutExpired, OSError):
                self._kill(proc)
                proc.wait()
        _live.discard(self)

    @property
    def pid(self) -> int | None:
        p = self._proc
        return p.pid if p is not None else None

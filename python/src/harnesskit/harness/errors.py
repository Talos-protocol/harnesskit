"""Errors of the harness client."""

from __future__ import annotations


class HarnessError(Exception):
    """The engine could not run (a bad spec, a missing binary, the engine process died)."""


class ModelError(Exception):
    """Raise from a host model function to tell the engine how the call failed.

    ``kind``: ``transient`` (retried with backoff), ``overflow`` (the prompt was too long; the
    engine shrinks the context and retries), ``unsupported`` (an endpoint feature named by
    ``feature`` was rejected; the engine stops sending it) or ``fatal`` (the run ends).
    """

    def __init__(self, message: str, kind: str = "fatal", feature: str | None = None) -> None:
        super().__init__(message)
        self.kind = kind
        self.feature = feature

    def to_reply(self) -> dict:
        err = {"kind": self.kind, "message": str(self)}
        if self.feature:
            err["feature"] = self.feature
        return {"error": err}

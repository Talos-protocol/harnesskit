"""Errors raised by the engine client. Every failure is an :class:`EngineError` with a stable
``code``, so callers branch on codes, not on message text."""

from __future__ import annotations


class ErrorCode:
    """JSON-RPC and engine error codes (protocol ``hk-engine/1``), plus client-side codes."""

    PARSE_ERROR = -32700
    INVALID_REQUEST = -32600
    METHOD_NOT_FOUND = -32601
    INVALID_PARAMS = -32602
    INTERNAL = -32603
    ENGINE = -32001
    NOT_INITIALIZED = -32002
    UNKNOWN_UNIT = -32004
    UNKNOWN_ITEM = -32005
    UNKNOWN_PASSAGE = -32006
    REGISTER_RULE = -32007
    #: The engine binary could not be found or built.
    NOT_FOUND = -1
    #: The engine process exited while a request was in flight.
    CRASHED = -2
    #: The request did not complete in time.
    TIMEOUT = -3
    #: The workspace was closed.
    CLOSED = -4


class EngineError(Exception):
    """A failed engine call."""

    def __init__(self, code: int, message: str, method: str | None = None) -> None:
        super().__init__(f"{method}: {message}" if method else message)
        self.code = code
        self.method = method
        self.message = message

    @property
    def is_invalid_params(self) -> bool:
        """True for bad arguments the caller can fix."""
        return self.code == ErrorCode.INVALID_PARAMS

    @property
    def is_unknown_id(self) -> bool:
        """True for unknown unit or memory item ids."""
        return self.code in (ErrorCode.UNKNOWN_UNIT, ErrorCode.UNKNOWN_ITEM, ErrorCode.UNKNOWN_PASSAGE)

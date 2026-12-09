"""HarnessKit engine: deterministic code context and project memory for a workspace.

The engine is a native process (Rust) that this package finds, starts, talks to and stops for
you; nothing here re-implements it. Start with :func:`open_workspace`.
"""

from ._binary import resolve_engine_binary
from .errors import EngineError, ErrorCode
from .workspace import (
    AsyncWorkspace,
    CodeApi,
    ContextApi,
    EvidenceApi,
    MemoryApi,
    Workspace,
    open_workspace,
    open_workspace_async,
)

__all__ = [
    "AsyncWorkspace",
    "CodeApi",
    "ContextApi",
    "EngineError",
    "ErrorCode",
    "EvidenceApi",
    "MemoryApi",
    "Workspace",
    "open_workspace",
    "open_workspace_async",
    "resolve_engine_binary",
]

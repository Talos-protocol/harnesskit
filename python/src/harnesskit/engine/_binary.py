"""Finding the engine binary, so callers never have to.

Order:

1. ``HK_ENGINE_BIN``, when set;
2. the binary shipped inside this package (``harnesskit/engine/bin/hk-engine``, present in
   platform wheels);
3. inside the HarnessKit repository, ``rust/target/{release,debug}/hk-engine``, rebuilt with
   ``cargo build --release -p hk-engine`` when missing or older than the Rust sources (set
   ``HK_ENGINE_AUTOBUILD=0`` to turn that off);
4. ``hk-engine`` on ``PATH``.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

from .errors import EngineError, ErrorCode

EXE = "hk-engine.exe" if sys.platform == "win32" else "hk-engine"
_built: str | None = None


def repo_rust_dir(start: Path | None = None) -> Path | None:
    """The HarnessKit repository's ``rust/`` directory, when this file runs from a checkout."""
    d = (start or Path(__file__)).resolve()
    for p in [d, *d.parents][:10]:
        cand = p / "rust"
        if (cand / "crates" / "hk-engine" / "Cargo.toml").exists():
            return cand
    return None


def _newest_source(rust: Path) -> float:
    newest = 0.0
    for p in (rust / "crates").rglob("*"):
        if p.suffix == ".rs" or p.name == "Cargo.toml":
            newest = max(newest, p.stat().st_mtime)
    for name in ("Cargo.toml", "Cargo.lock"):
        f = rust / name
        if f.exists():
            newest = max(newest, f.stat().st_mtime)
    return newest


def _from_repo() -> str | None:
    global _built
    rust = repo_rust_dir()
    if rust is None:
        return None
    if _built:
        return _built
    release = rust / "target" / "release" / EXE
    debug = rust / "target" / "debug" / EXE
    fresh = release.exists() and release.stat().st_mtime >= _newest_source(rust)
    if fresh:
        return str(release)
    if os.environ.get("HK_ENGINE_AUTOBUILD") != "0" and shutil.which("cargo"):
        print("harnesskit: building the engine (cargo build --release -p hk-engine); this happens once per change", file=sys.stderr)
        r = subprocess.run(["cargo", "build", "--release", "-q", "-p", "hk-engine"], cwd=rust, stdin=subprocess.DEVNULL)
        if r.returncode == 0 and release.exists():
            _built = str(release)
            return _built
        raise EngineError(ErrorCode.NOT_FOUND, f"building the engine failed (cargo exited with {r.returncode}); see the output above")
    for p in (release, debug):
        if p.exists():
            return str(p)
    return None


def resolve_engine_binary() -> str:
    """Resolve the engine binary, or raise an :class:`EngineError` that says how to get one."""
    env = os.environ.get("HK_ENGINE_BIN")
    if env:
        p = Path(env).resolve()
        if not p.exists():
            raise EngineError(ErrorCode.NOT_FOUND, f"HK_ENGINE_BIN points at {p}, which does not exist")
        return str(p)
    packaged = Path(__file__).parent / "bin" / EXE
    if packaged.exists():
        return str(packaged)
    found = _from_repo() or shutil.which(EXE)
    if found:
        return found
    raise EngineError(
        ErrorCode.NOT_FOUND,
        f"no HarnessKit engine binary for {sys.platform}. Install a platform wheel of harnesskit, put hk-engine on "
        "PATH, set HK_ENGINE_BIN, or build it with `cargo build --release -p hk-engine` in rust/",
    )

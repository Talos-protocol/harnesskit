"""Finding the ``harnesskit`` binary (the out-of-process transport and the command line).

Order: ``HARNESSKIT_BIN`` (or ``HK_HARNESS_BIN``); the binary shipped in this package
(``harnesskit/bin``); inside the HarnessKit repository, ``rust/target/release/harnesskit``, built
with cargo when missing (``HK_ENGINE_AUTOBUILD=0`` turns that off; cargo itself skips an
up-to-date build); ``harnesskit`` on ``PATH`` (other than this package's own launcher).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

from ..engine._binary import repo_rust_dir
from .errors import HarnessError

EXE = "harnesskit.exe" if sys.platform == "win32" else "harnesskit"
_resolved: str | None = None


def resolve_harness_binary() -> str:
    global _resolved
    if _resolved:
        return _resolved
    env = os.environ.get("HARNESSKIT_BIN") or os.environ.get("HK_HARNESS_BIN")
    if env:
        p = Path(env).resolve()
        if not p.exists():
            raise HarnessError(f"HARNESSKIT_BIN points at {p}, which does not exist")
        _resolved = str(p)
        return _resolved
    packaged = Path(__file__).parent.parent / "bin" / EXE
    if packaged.exists():
        _resolved = str(packaged)
        return _resolved
    rust = repo_rust_dir()
    if rust is not None:
        release = rust / "target" / "release" / EXE
        if os.environ.get("HK_ENGINE_AUTOBUILD") != "0" and shutil.which("cargo"):
            r = subprocess.run(["cargo", "build", "--release", "-q", "-p", "hk-harness"], cwd=rust, stdin=subprocess.DEVNULL)
            if r.returncode != 0:
                raise HarnessError(f"building hk-harness failed (cargo exited with {r.returncode}); see the output above")
        if release.exists():
            _resolved = str(release)
            return _resolved
    # A `harnesskit` on PATH that is a real binary (not this package's Python launcher).
    found = shutil.which(EXE)
    if found and not _is_python_launcher(found):
        _resolved = found
        return found
    raise HarnessError("harnesskit was not found: install the wheel for your platform, set HARNESSKIT_BIN, or build it with `cargo build --release -p hk-harness` in rust/")


def _is_python_launcher(path: str) -> bool:
    try:
        with open(path, "rb") as f:
            return f.read(2) == b"#!"
    except OSError:
        return False

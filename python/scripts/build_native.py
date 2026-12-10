"""Build the engine for Python from this checkout: the in-process extension and the binary.

    python3 python/scripts/build_native.py

Puts the ``hk_harness_native`` module (PyO3) into ``src/harnesskit/`` so ``harnesskit.harness``
runs the engine in process; without it the client falls back to the ``harnesskit`` binary. The
release workflow puts the same module, and the binary, into each platform's wheel.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RUST = ROOT / "rust"
DEST = ROOT / "python" / "src" / "harnesskit"


def main() -> int:
    env_python = {"PYO3_PYTHON": sys.executable}
    r = subprocess.run(["cargo", "build", "--release", "-q", "-p", "hk-py", "-p", "hk-harness"], cwd=RUST, env={**__import__("os").environ, **env_python})
    if r.returncode:
        return r.returncode
    lib = {"darwin": "libhk_harness_native.dylib", "win32": "hk_harness_native.dll"}.get(sys.platform, "libhk_harness_native.so")
    target = DEST / ("hk_harness_native.pyd" if sys.platform == "win32" else "hk_harness_native.abi3.so")
    shutil.copy2(RUST / "target" / "release" / lib, target)
    print(f"wrote {target.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

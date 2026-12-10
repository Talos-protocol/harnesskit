"""The ``harnesskit`` command, for a Python project that installed the package.

It runs the engine binary shipped in the wheel (or found as described in
:func:`harnesskit.harness._binary.resolve_harness_binary`), and tells it how this project starts
it, so ``harnesskit init --agent …`` writes agent configs that work from this project only.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def _launcher() -> str:
    """How agents in this project start harnesskit again: through uv when the project uses it."""
    cwd = Path.cwd()
    for d in [cwd, *cwd.parents]:
        if (d / "uv.lock").exists():
            return "uv run --quiet harnesskit"
        if (d / ".venv" / "bin" / "harnesskit").exists():
            return ".venv/bin/harnesskit"
        if (d / "pyproject.toml").exists() or (d / ".git").exists():
            break
    return f"{sys.executable} -m harnesskit"


def main() -> int:
    from .harness._binary import resolve_harness_binary
    from .harness.errors import HarnessError

    try:
        exe = resolve_harness_binary()
    except HarnessError as e:
        print(f"harnesskit: {e}", file=sys.stderr)
        return 2
    env = dict(os.environ)
    env.setdefault("HARNESSKIT_LAUNCHER", _launcher())
    if os.name != "nt":
        os.execve(exe, [exe, *sys.argv[1:]], env)
    return subprocess.call([exe, *sys.argv[1:]], env=env)


if __name__ == "__main__":
    raise SystemExit(main())

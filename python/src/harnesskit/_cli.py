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
        for venv_bin in (".venv/bin/harnesskit", ".venv/Scripts/harnesskit.exe"):
            if (d / venv_bin).exists():
                return venv_bin
        if (d / "pyproject.toml").exists() or (d / ".git").exists():
            break
    return f"{sys.executable} -m harnesskit"


def main() -> int:
    from .harness._binary import resolve_harness_binary
    from .harness.errors import HarnessError

    if os.environ.get("_HARNESSKIT_PY_LAUNCHER"):
        # The binary found on PATH was this launcher again (a pip .exe shim on Windows, say).
        print("harnesskit: the engine binary is missing from this install and the `harnesskit` on PATH is this launcher. Reinstall harnesskit-cli from a wheel for your platform, or set HARNESSKIT_BIN.", file=sys.stderr)
        return 2
    try:
        exe = resolve_harness_binary()
    except HarnessError as e:
        print(f"harnesskit: {e}", file=sys.stderr)
        return 2
    env = dict(os.environ)
    env.setdefault("HARNESSKIT_LAUNCHER", _launcher())
    env["_HARNESSKIT_PY_LAUNCHER"] = "1"
    if os.name != "nt" and not os.access(exe, os.X_OK):
        try:  # an unpacker that dropped the executable bit
            os.chmod(exe, os.stat(exe).st_mode | 0o111)
        except OSError:
            pass
    try:
        if os.name != "nt":
            os.execve(exe, [exe, *sys.argv[1:]], env)
        return subprocess.call([exe, *sys.argv[1:]], env=env)
    except KeyboardInterrupt:
        return 130
    except OSError as e:
        print(f"harnesskit: cannot start {exe}: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

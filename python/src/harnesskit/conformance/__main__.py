"""python -m harnesskit.conformance run|normalize ..."""

from __future__ import annotations

import argparse
import asyncio
import sys

from ..journal import FileJournalStore
from .runner import load_case, normalize, run_case


def main() -> int:
    p = argparse.ArgumentParser(prog="harnesskit.conformance")
    p.add_argument("cmd", choices=["run", "normalize"])
    p.add_argument("--case")
    p.add_argument("--journal", required=True)
    p.add_argument("--crash-after", type=int)
    p.add_argument("--crash-in-tool")
    a = p.parse_args()
    if a.cmd == "run":
        return asyncio.run(run_case(load_case(a.case), a.journal, a.crash_after, a.crash_in_tool))
    sys.stdout.write("\n".join(normalize(FileJournalStore(a.journal).load())) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

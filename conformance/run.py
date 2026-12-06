#!/usr/bin/env python3
"""Cross-language conformance driver.

For every case:
  1. each language runs it uninterrupted and must match the golden trajectory;
  2. for every journal position n, one language crashes after n appends and a
     DIFFERENT language resumes the same journal; the result must match golden.
Stdlib only.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CASES = sorted((ROOT / "conformance/cases").glob("*.json"))

LANGS = {
    "ts": ["node", str(ROOT / "ts/src/conformance/cli.ts")],
    "py": [str(ROOT / "python/.venv/bin/python"), "-m", "harnesskit.conformance"],
    "rs": [str(ROOT / "rust/target/debug/harnesskit-conformance")],
}


def run(lang: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(LANGS[lang] + list(args), capture_output=True, text=True, cwd=ROOT, env={**os.environ, "NODE_NO_WARNINGS": "1"})


def normalized(journal: str) -> list[str]:
    out = run("ts", "normalize", "--journal", journal)
    return out.stdout.strip().split("\n")


def main() -> int:
    langs = [l for l in LANGS if len(sys.argv) < 2 or l in sys.argv[1:]]
    failures, checks = [], 0
    with tempfile.TemporaryDirectory() as tmp:
        for case_path in CASES:
            case = json.loads(case_path.read_text(encoding="utf-8"))
            name = case["name"]
            golden = (ROOT / f"conformance/golden/{name}.jsonl").read_text(encoding="utf-8").strip().split("\n")
            for lang in langs:
                j = f"{tmp}/{name}-{lang}.jsonl"
                p = run(lang, "run", "--case", str(case_path), "--journal", j)
                checks += 1
                if p.returncode != 0 or normalized(j) != golden:
                    failures.append(f"{name}: {lang} uninterrupted (exit {p.returncode}) {p.stderr[-300:]}")
            for n in range(1, len(golden)):
                a = langs[n % len(langs)]
                b = langs[(n + 1) % len(langs)]
                j = f"{tmp}/{name}-x{n}.jsonl"
                p1 = run(a, "run", "--case", str(case_path), "--journal", j, "--crash-after", str(n))
                p2 = run(b, "run", "--case", str(case_path), "--journal", j)
                checks += 1
                if p1.returncode != 75:
                    failures.append(f"{name}: {a} crash-after {n} exited {p1.returncode} {p1.stderr[-300:]}")
                elif p2.returncode == 76 and name == "unknown-outcome":
                    continue
                elif p2.returncode != 0 or normalized(j) != golden:
                    failures.append(f"{name}: crash in {a} at {n}, resume in {b} (exit {p2.returncode}) {p2.stderr[-300:]}")
            print(f"  {name}: ok" if not any(f.startswith(name + ":") for f in failures) else f"  {name}: FAIL")
    print(f"{checks} checks, {len(failures)} failures")
    for f in failures:
        print("  -", f)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

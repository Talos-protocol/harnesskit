import json

import pytest

from harnesskit.conformance.runner import CONFORMANCE_DIR, load_case, normalize, run_case
from harnesskit.durable import DurableContext, NondeterminismError
from harnesskit.journal import FileJournalStore, MemoryJournalStore

CASES = [load_case(p) for p in sorted((CONFORMANCE_DIR / "cases").glob("*.json"))]


def golden(name):
    return (CONFORMANCE_DIR / "golden" / f"{name}.jsonl").read_text(encoding="utf-8").strip().split("\n")


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
async def test_golden(case, tmp_path):
    j = str(tmp_path / "j.jsonl")
    assert await run_case(case, j) == 0
    assert normalize(FileJournalStore(j).load()) == golden(case["name"])


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
async def test_crash_everywhere_then_resume(case, tmp_path):
    expected = golden(case["name"])
    for n in range(1, len(expected)):
        j = str(tmp_path / f"j{n}.jsonl")
        assert await run_case(case, j, crash_after=n) == 75
        code = await run_case(case, j)
        if case["name"] == "unknown-outcome" and code == 76:
            continue
        assert code == 0, f"resume after crash-after {n}"
        assert normalize(FileJournalStore(j).load()) == expected, f"crash-after {n}"


async def test_reconcile_after_crash_inside_tool(tmp_path):
    case = next(c for c in CASES if c["name"] == "external-reconcile")
    j = str(tmp_path / "j.jsonl")
    assert await run_case(case, j, crash_in_tool="post_comment") == 75
    assert await run_case(case, j) == 0
    events = FileJournalStore(j).load()
    assert any(e["type"] == "activity.completed" and e["data"].get("reconciled") for e in events)
    assert len(json.loads(open(j + ".external.json").read())) == 1
    assert normalize(events) == golden("external-reconcile")


async def test_unknown_outcome_suspends(tmp_path):
    case = next(c for c in CASES if c["name"] == "unknown-outcome")
    j = str(tmp_path / "j.jsonl")
    assert await run_case(case, j, crash_in_tool="page_oncall") == 75
    assert await run_case(case, j) == 76
    last = FileJournalStore(j).load()[-1]
    assert last["type"] == "run.suspended" and last["data"]["reason"] == "unknown_outcome"


def test_nondeterminism_detected():
    store = MemoryJournalStore()
    DurableContext(store, "r").emit("phase.started", {"phase": "x"})
    with pytest.raises(NondeterminismError):
        DurableContext(store, "r").emit("phase.started", {"phase": "y"})


async def test_completed_activity_not_reexecuted():
    store = MemoryJournalStore()
    calls = []

    async def work(_k):
        calls.append(1)
        return len(calls)

    assert await DurableContext(store, "r").activity("w", {"n": 1}, work, "pure") == 1
    assert await DurableContext(store, "r").activity("w", {"n": 1}, work, "pure") == 1
    assert len(calls) == 1

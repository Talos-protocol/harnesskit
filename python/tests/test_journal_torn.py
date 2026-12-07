import pytest

from harnesskit.journal import FileJournalStore


def ev(seq: int) -> dict:
    return {"v": "harnesskit/0.1", "run_id": "r", "seq": seq, "ts": "t", "type": "run.started", "data": {"n": seq}}


def test_torn_final_line_is_truncated_so_next_append_is_clean(tmp_path):
    path = tmp_path / "journal.jsonl"
    store = FileJournalStore(str(path))
    store.append(ev(0))
    store.append(ev(1))
    with open(path, "a", encoding="utf-8") as f:
        f.write('{"v":"harnesskit/0.1","run_id":"r","seq":2,"ty')
    reopened = FileJournalStore(str(path))
    assert len(reopened.load()) == 2
    reopened.append(ev(2))
    reopened.append(ev(3))
    assert [e["seq"] for e in FileJournalStore(str(path)).load()] == [0, 1, 2, 3]


def test_corrupt_line_before_the_end_is_an_error(tmp_path):
    path = tmp_path / "journal.jsonl"
    store = FileJournalStore(str(path))
    store.append(ev(0))
    with open(path, "a", encoding="utf-8") as f:
        f.write("garbage\n")
    store.append(ev(1))
    with pytest.raises(ValueError, match="corrupt line 2"):
        FileJournalStore(str(path)).load()

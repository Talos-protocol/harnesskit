"""LongMemEval retrieval through the real memory engine (tier 1 of the memory benchmark plan).

For each question, a fresh in-memory workspace ingests the question's haystack (each round, a
user turn plus the assistant's reply, is one `message` item: the user turn as `text`, the reply
as `detail`, the session as `session`, the session date as `valid_from`), then asks the question
at its own date with sessions grouped. We report whether the labelled evidence sessions come back:
`all@k` (every evidence session in the top k) and `any@k`, by question type, with ingest and
query latency. No model is involved.

Usage (from the repository root):

    python3 -I evals/memory/longmemeval_retrieval.py <longmemeval_s_cleaned.json> <out.json> [--limit N]

The dataset is public: https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python" / "src"))

from harnesskit.engine import open_workspace  # noqa: E402

KS = (1, 3, 5, 10, 20)


def rounds(session: list[dict]) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    i = 0
    while i < len(session):
        user, reply = "", ""
        if session[i]["role"] == "user":
            user = session[i]["content"]
            if i + 1 < len(session) and session[i + 1]["role"] == "assistant":
                reply = session[i + 1]["content"]
                i += 1
        else:
            reply = session[i]["content"]
        i += 1
        out.append((user, reply))
    return out


PERSIST = False


def run_question(x: dict) -> dict:
    drafts = []
    for sid, date, sess in zip(x["haystack_session_ids"], x["haystack_dates"], x["haystack_sessions"]):
        for user, reply in rounds(sess):
            text = user.strip() or reply.strip()
            if not text:
                continue
            d = {
                "kind": "message",
                "text": text[:30000],
                "session": sid,
                "valid_from": date,
                "provenance": {"run_id": "longmemeval", "source": "import"},
            }
            if user.strip() and reply.strip():
                d["detail"] = reply[:60000]
            drafts.append(d)
    with tempfile.TemporaryDirectory() as tmp, open_workspace(tmp, persist=PERSIST) as ws:
        t0 = time.perf_counter()
        rep = ws.memory.remember(drafts, now=x["question_date"])
        ingest_ms = (time.perf_counter() - t0) * 1000
        rejected = sum(1 for r in rep["results"] if r["status"] == "rejected")
        t1 = time.perf_counter()
        res = ws.memory.search(x["question"], k=50, group_by_session=True, now=x["question_date"])
        query_ms = (time.perf_counter() - t1) * 1000
        t2 = time.perf_counter()
        ws.memory.search(x["question"], k=50, group_by_session=True, now=x["question_date"])
        cached_ms = (time.perf_counter() - t2) * 1000
    ranked = [s["session"] for s in res["sessions"]]
    gold = set(x["answer_session_ids"])
    out = {"id": x["question_id"], "type": x["question_type"], "items": len(drafts), "rejected": rejected}
    for k in KS:
        top = set(ranked[:k])
        out[f"all@{k}"] = float(gold <= top)
        out[f"any@{k}"] = float(bool(gold & top))
    out.update(ingest_ms=ingest_ms, query_ms=query_ms, cached_ms=cached_ms, window=res.get("window") is not None)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("data")
    ap.add_argument("out")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--persist", action="store_true", help="store memory in SQLite (default: in memory only)")
    a = ap.parse_args()
    global PERSIST
    PERSIST = a.persist
    data = [x for x in json.load(open(a.data)) if not x["question_id"].endswith("_abs")]
    if a.limit:
        data = data[: a.limit]
    rows = []
    t = time.perf_counter()
    for i, x in enumerate(data):
        rows.append(run_question(x))
        if (i + 1) % 50 == 0:
            print(f"{i + 1}/{len(data)} questions, {time.perf_counter() - t:.0f}s", file=sys.stderr)
    json.dump(rows, open(a.out, "w"), indent=1)
    n = len(rows)
    print(f"questions {n}; items per question median {statistics.median(r['items'] for r in rows):.0f}; rejected items {sum(r['rejected'] for r in rows)}")
    print("overall " + "  ".join(f"all@{k} {sum(r[f'all@{k}'] for r in rows) / n:.3f}" for k in KS) + f"  any@5 {sum(r['any@5'] for r in rows) / n:.3f}")
    by = defaultdict(list)
    for r in rows:
        by[r["type"]].append(r)
    for typ in sorted(by):
        rs = by[typ]
        print(f"  {typ:28} n={len(rs):3}  all@5 {sum(r['all@5'] for r in rs) / len(rs):.3f}  all@10 {sum(r['all@10'] for r in rs) / len(rs):.3f}")
    for key in ("ingest_ms", "query_ms", "cached_ms"):
        v = sorted(r[key] for r in rows)
        print(f"{key}: median {statistics.median(v):.1f}  p90 {v[int(0.9 * (n - 1))]:.1f}  max {v[-1]:.1f}")


if __name__ == "__main__":
    main()

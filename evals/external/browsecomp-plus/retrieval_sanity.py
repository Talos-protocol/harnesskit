"""BrowseComp-Plus wiring sanity (no model): BM25 retrieval with the OFFICIAL searcher
class and the OFFICIAL prebuilt Lucene index, scored with pyserini's trec_eval against
the OFFICIAL evidence and gold qrels. If our wiring is right, these numbers reproduce
the retriever-only rows the BrowseComp-Plus paper reports for BM25.

Run from the BrowseComp-Plus checkout with its venv:
    .venv-hk/bin/python <this file> --out <dir> [--k 1000] [--max-queries 100]   # repeat until summary.json exists
"""
import argparse
import gc
import json
import os
import platform
import subprocess
import sys
import time

sys.path.insert(0, os.getcwd())


def ensure_java_home() -> None:
    """pyjnius needs JAVA_HOME (it looks for javac otherwise, which a JRE lacks)."""
    import shutil

    java = shutil.which("java")
    if java and not os.environ.get("JAVA_HOME"):
        os.environ["JAVA_HOME"] = os.path.dirname(os.path.dirname(os.path.realpath(java)))
    # pyserini.encode builds an OpenAI client at import time and newer openai SDKs refuse
    # a missing key. BM25 never calls it; give this process (only) an inert placeholder.
    os.environ.setdefault("OPENAI_API_KEY", "unused-by-bm25-retrieval")
    try:  # bound the JVM heap: batch BM25 over paragraph-long queries can exhaust the default
        import jnius_config

        if not jnius_config.vm_running:
            jnius_config.add_options(f"-Xmx{os.environ.get('BCP_JAVA_HEAP', '3g')}")
    except Exception:
        pass


def official_bm25_searcher(home: str):
    """Import the OFFICIAL BM25Searcher without executing searcher/searchers/__init__.py,
    which also imports the FAISS/Tevatron dense searchers (heavy deps BM25 does not need)."""
    import types

    for name, sub in (("searcher", "searcher"), ("searcher.searchers", os.path.join("searcher", "searchers"))):
        if name not in sys.modules:
            m = types.ModuleType(name)
            m.__path__ = [os.path.join(home, sub)]
            sys.modules[name] = m
    from searcher.searchers.bm25_searcher import BM25Searcher  # official class

    return BM25Searcher


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--index", default="indexes/bm25")
    ap.add_argument("--queries", default="topics-qrels/queries.tsv")
    ap.add_argument("--k", type=int, default=1000)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--max-queries", type=int, default=0, help="stop after this many new queries (run again to resume)")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    ensure_java_home()
    BM25Searcher = official_bm25_searcher(os.getcwd())
    searcher = BM25Searcher(argparse.Namespace(index_path=a.index))
    queries = []
    with open(a.queries, encoding="utf-8") as f:
        for line in f:
            qid, q = line.rstrip("\n").split("\t", 1)
            queries.append((qid, q))
    if a.limit:
        queries = queries[: a.limit]
    run_path = os.path.join(a.out, "bm25.trec")
    t0 = time.time()
    # Resumable: Anserini materialises every hit's stored document, so k=1000 over ~100K
    # long web pages is memory-hungry and an 8 GB host may kill the process. Each query's
    # hits are written in one flushed block; on restart the last (possibly partial) query
    # is dropped and redone, and finished queries are skipped.
    done: list = []
    if os.path.exists(run_path):
        lines = open(run_path).read().splitlines()
        order = []
        for line in lines:
            qid = line.split(" ", 1)[0]
            if not order or order[-1] != qid:
                order.append(qid)
        keep = set(order[:-1])
        with open(run_path, "w") as f:
            f.writelines(l + "\n" for l in lines if l.split(" ", 1)[0] in keep)
        done = order[:-1]
    todo = [(qid, q) for qid, q in queries if qid not in set(done)]
    if a.max_queries:
        todo = todo[: a.max_queries]
    with open(run_path, "a") as out:
        for i, (qid, q) in enumerate(todo, start=1):
            hits = searcher.searcher.search(q, a.k)
            out.write("".join(f"{qid} Q0 {hit.docid} {rank} {hit.score:.6f} bm25\n" for rank, hit in enumerate(hits, start=1)))
            out.flush()
            del hits
            if i % 20 == 0:
                gc.collect()
    elapsed = time.time() - t0
    remaining = len(queries) - len(done) - len(todo)
    if remaining > 0:
        print(json.dumps({"partial": True, "done": len(done) + len(todo), "remaining": remaining}))
        return

    metrics = {}
    for qrel in ("qrel_evidence", "qrel_golds"):
        res = subprocess.run(
            [sys.executable, "-m", "pyserini.eval.trec_eval", "-c", "-m", "recall.5,100,1000", "-m", "ndcg_cut.10",
             f"topics-qrels/{qrel}.txt", run_path],
            capture_output=True, text=True,
        )
        vals = {}
        for line in res.stdout.splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[1] == "all":
                vals[parts[0]] = float(parts[2])
        metrics[qrel] = vals or {"error": res.stderr[-2000:]}

    ref = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    summary = {
        "benchmark": "browsecomp-plus",
        "kind": "retrieval-wiring-sanity",
        "is_sanity": True,
        "retriever": "BM25 via official searcher.searchers.bm25_searcher.BM25Searcher (pyserini LuceneSearcher, default k1=0.9 b=0.4) over the official prebuilt index Tevatron/browsecomp-plus-indexes bm25/",
        "scorer": "pyserini.eval.trec_eval -c against official topics-qrels",
        "bcp_commit": ref,
        "queries": len(queries),
        "k": a.k,

        "seconds": round(elapsed, 1),
        "metrics": metrics,
        "host": {"platform": platform.platform(), "machine": platform.machine(), "cpus": os.cpu_count()},
    }
    with open(os.path.join(a.out, "summary.json"), "w") as f:
        json.dump(summary, f, indent=2)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()

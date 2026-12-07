"""BrowseComp-Plus retrieval tools for agents, as shell commands, so that every agent
kind (embedded loop, codex, claude, agy) gets the SAME tools under every condition.

    search "<query>"         top-5 BM25 hits, snippets cut to 512 Qwen3-0.6B tokens
    get_document <docid>     the full document

These mirror the official MCP tools in searcher/mcp_server.py + searcher/tools.py
(k=5, snippet_max_tokens=512, include_get_document=True) over the official BM25
index, using the official BM25Searcher class. Every call is appended to
$BCP_LOG (JSONL): the tool, its argument, the returned docids and texts. The
adapter reads that log for retrieved_docids, tool_call_counts and the guarantee
checks (numbers and quotes in the answer vs. what the agent actually retrieved).

Env: BCP_HOME (official checkout), BCP_LOG (log path), BCP_K (default 5),
     BCP_SNIPPET_TOKENS (default 512; -1 disables).
"""
import argparse
import json
import os
import sys

HOME = os.environ.get("BCP_HOME", os.path.expanduser("~/bench/BrowseComp-Plus"))
sys.path.insert(0, HOME)


def ensure_java_home() -> None:
    """pyjnius needs JAVA_HOME (it looks for javac otherwise, which a JRE lacks)."""
    import shutil

    java = shutil.which("java")
    if java and not os.environ.get("JAVA_HOME"):
        os.environ["JAVA_HOME"] = os.path.dirname(os.path.dirname(os.path.realpath(java)))
    # pyserini.encode builds an OpenAI client at import time and newer openai SDKs refuse
    # a missing key. BM25 never calls it; give this process (only) an inert placeholder.
    os.environ.setdefault("OPENAI_API_KEY", "unused-by-bm25-retrieval")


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
    ap.add_argument("tool", choices=["search", "get_document"])
    ap.add_argument("arg", nargs="+")
    a = ap.parse_args()
    arg = " ".join(a.arg)
    ensure_java_home()
    BM25Searcher = official_bm25_searcher(HOME)
    s = BM25Searcher(argparse.Namespace(index_path=os.path.join(HOME, "indexes", "bm25")))
    log = os.environ.get("BCP_LOG")
    if a.tool == "search":
        k = int(os.environ.get("BCP_K", "5"))
        n_tok = int(os.environ.get("BCP_SNIPPET_TOKENS", "512"))
        hits = s.search(arg, k)
        tok = None
        if n_tok > 0:
            from transformers import AutoTokenizer

            tok = AutoTokenizer.from_pretrained("Qwen/Qwen3-0.6B")
        out = []
        for h in hits:
            text = h["text"]
            if tok is not None:
                ids = tok.encode(text, add_special_tokens=False)
                if len(ids) > n_tok:
                    text = tok.decode(ids[:n_tok], skip_special_tokens=True)
            out.append({"docid": h["docid"], "score": h["score"], "snippet": text})
        print(json.dumps(out, ensure_ascii=False, indent=1))
        record = {"tool": "search", "query": arg, "docids": [h["docid"] for h in hits], "texts": [o["snippet"] for o in out]}
    else:
        d = s.get_document(arg)
        print(json.dumps(d, ensure_ascii=False, indent=1) if d else json.dumps({"error": f"no document {arg}"}))
        record = {"tool": "get_document", "docid": arg, "docids": [arg] if d else [], "texts": [d["text"]] if d else []}
    if log:
        with open(log, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()

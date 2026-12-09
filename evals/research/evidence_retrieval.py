#!/usr/bin/env python3
"""Model-free retrieval eval of the evidence engine on MuSiQue-Ans (design doc 24 §5).

  python3 evals/research/evidence_retrieval.py RAW_DEV_JSONL [--limit N] [--ids FILE] [--out FILE]

RAW_DEV_JSONL is the pinned MuSiQue-Ans v1.0 dev file (see evals/external/data/build_public.py;
sha256 15fa6379…), which keeps each question's gold decomposition. Each question's 20 paragraphs
are one collection (url p<idx>). Four ways to find the supporting paragraphs:

  current      the research harness's search tool today (FixtureSources: count of query words a
               paragraph contains, top 8), on the whole question
  engine       the evidence engine on the whole question
  iterative    the engine without a model: read the top unread passage, seed the next search with
               everything read, repeat (the graph walk alone)
  hop-by-hop   the engine on MuSiQue's gold sub-questions, each with the earlier hops' answers
               carried (#1, #2 substituted) and earlier paragraphs read: the register approach
               with a perfect decomposition, i.e. an upper bound for retrieval, not a QA score

Metrics: all supporting paragraphs within the first k results (k = 5, 8) or within the first N
reads (N = 5, 8); for hop-by-hop, the share of hops whose paragraph ranks first among unread
passages and the share of questions where every hop does (chain@1). No model, no network.
"""

import argparse
import json
import os
import re
import sys
import tempfile
from collections import defaultdict

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(KIT, "python", "src"))
from harnesskit.engine import open_workspace  # noqa: E402


def current_search(paras, query, k=8):
    """FixtureSources.search, as in ts/src/recipes/research/sources.ts."""
    terms = [t for t in re.split(r"\W+", query.lower()) if len(t) > 2]
    scored = []
    for p in paras:
        hay = f"{p['title']} {p['paragraph_text']}".lower()
        s = sum(1 for t in terms if t in hay)
        if s > 0:
            scored.append((-s, f"https://paragraphs.musique.invalid/x/{p['idx']}", p["idx"]))
    scored.sort()
    return [i for _, _, i in scored[:k]]


def sub_query(text, answers):
    q = re.sub(r"#(\d+)", lambda m: answers[int(m.group(1)) - 1] if int(m.group(1)) <= len(answers) else "", text)
    return q.replace(">>", " ").strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("raw")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--ids", help="a file of question ids (one per line, or a JSON list) to restrict to")
    ap.add_argument("--out")
    a = ap.parse_args()
    rows = [json.loads(line) for line in open(a.raw)]
    rows = [r for r in rows if r.get("answerable", True)]
    if a.ids:
        text = open(a.ids).read()
        ids = set(json.loads(text)) if text.lstrip().startswith("[") else {l.strip() for l in text.splitlines() if l.strip()}
        rows = [r for r in rows if r["id"] in ids]
    if a.limit:
        rows = rows[: a.limit]
    agg = defaultdict(lambda: defaultdict(int))
    per = []
    with open_workspace(tempfile.mkdtemp(prefix="hk-evr-"), persist=False) as ws:
        ev = ws.evidence
        for n, r in enumerate(rows):
            hops = r["id"].split("hop")[0] + "hop"
            paras = r["paragraphs"]
            sup = {p["idx"] for p in paras if p["is_supporting"]}
            col = f"q{n}"
            ev.add(col, [{"url": f"p{p['idx']}", "title": p["title"], "text": p["paragraph_text"]} for p in paras])
            idx = lambda hits: [int(h["url"][1:]) for h in hits]
            row = {"id": r["id"], "hops": hops}
            for k in (5, 8):
                row[f"current@{k}"] = sup <= set(current_search(paras, r["question"], k))
                row[f"engine@{k}"] = sup <= set(idx(ev.search(col, r["question"], k=k)))
            # Iterative, model-free: read the best unread passage, seed with what was read.
            read = []
            for step in range(8):
                hits = ev.search(col, r["question"], seeds=[f"p{i}" for i in read], unread_only=True, k=1)
                if not hits:
                    break
                i = int(hits[0]["url"][1:])
                ev.read(col, [f"p{i}"])
                read.append(i)
                if step + 1 in (5, 8):
                    row[f"iterative@{step + 1}"] = sup <= set(read)
            for s in (5, 8):
                row.setdefault(f"iterative@{s}", sup <= set(read))
            # Hop by hop with the gold decomposition and carried answers (fresh collection: nothing read).
            col2 = f"h{n}"
            ev.add(col2, [{"url": f"p{p['idx']}", "title": p["title"], "text": p["paragraph_text"]} for p in paras])
            answers, ok_all, firsts = [], True, []
            for h in r["question_decomposition"]:
                q = sub_query(h["question"], answers)
                target = h["paragraph_support_idx"]
                hits = idx(ev.search(col2, q, carry=answers[-1:] if answers else None, unread_only=True, k=3))
                cur = current_search(paras, q, 8)
                firsts.append((hits[:1] == [target], target in hits[:3], cur[:1] == [target]))
                ok_all &= hits[:1] == [target]
                if target is not None:
                    ev.read(col2, [f"p{target}"])
                answers.append(h["answer"])
            row["hop@1"] = sum(f[0] for f in firsts) / len(firsts)
            row["hop@3"] = sum(f[1] for f in firsts) / len(firsts)
            row["hop_current@1"] = sum(f[2] for f in firsts) / len(firsts)
            row["chain@1"] = ok_all
            row["chain_current@1"] = all(f[2] for f in firsts)
            ev.drop(col)
            ev.drop(col2)
            per.append(row)
            for key, v in row.items():
                if key in ("id", "hops"):
                    continue
                for group in ("all", hops):
                    agg[group][key] += float(v)
                    agg[group]["n_" + key] += 1
            if (n + 1) % 200 == 0:
                print(f"{n + 1}/{len(rows)}", file=sys.stderr)
    keys = ["current@5", "engine@5", "current@8", "engine@8", "iterative@5", "iterative@8", "hop_current@1", "hop@1", "hop@3", "chain_current@1", "chain@1"]
    summary = {g: {"n": int(agg[g]["n_engine@5"]), **{k: round(agg[g][k] / agg[g]["n_" + k], 3) for k in keys if agg[g]["n_" + k]}} for g in sorted(agg)}
    print(json.dumps(summary, indent=1))
    if a.out:
        json.dump({"summary": summary, "questions": per}, open(a.out, "w"), indent=1)


if __name__ == "__main__":
    main()

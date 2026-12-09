#!/usr/bin/env python3
"""Build the vendored public-benchmark data under evals/external/data/ from pinned sources.

  python3 -I evals/external/data/build_public.py DOWNLOAD_DIR

DOWNLOAD_DIR must hold the raw sources (fetched by `--fetch`, or by hand):
  musique_ans_dev.jsonl   huggingface.co/datasets/bdsaglam/musique @ 22873a40 (MuSiQue-Ans v1.0 dev, CC BY 4.0)
  swebench_lite.jsonl     princeton-nlp/SWE-bench_Lite test split @ 6ec7bb89 (MIT), via the datasets-server rows API
  classeval.jsonl         FudanSELab/ClassEval test split @ fef204b3 (MIT), via the datasets-server rows API
  polyglot/               github.com/Aider-AI/polyglot-benchmark @ 7e0611e7 (Exercism exercises, MIT)

Outputs (deterministic; sha256 of each printed and written to SOURCES.json):
  aider-polyglot-python/<exercise>/   all 34 Python exercises (stub, hidden test, instructions, example)
  swe-bench-lite-loc/tasks.jsonl      300 issues: repo, base commit, problem statement, gold files from the patch
  classeval/tasks.jsonl               100 classes: skeleton, hidden test, solution (oracle only)
  musique-ans/tasks.jsonl             400 questions in a salted order (sha256 salt below), with their 20 paragraphs;
                                      benchmarks take a prefix (30, 200, 400), so growing the file changes no prefix

  python3 -I evals/external/data/build_public.py DOWNLOAD_DIR --only-musique   rebuild only the MuSiQue sample
"""

import hashlib
import json
import os
import re
import shutil
import ssl
import sys
import tarfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
MUSIQUE_SALT = "hk-lift-2026-12-08"
# Python 3.10+ standard library module names, frozen here so the build does not depend on the builder's Python.
STDLIB = sorted(sys.stdlib_module_names) if hasattr(sys, "stdlib_module_names") else []
MUSIQUE_N = 400  # the first 30 are the sample the first experiments registered; the first 200 the 2026-12-08 rounds
PINS = {
    "musique": ("https://huggingface.co/datasets/bdsaglam/musique/resolve/22873a405dd809893b22ada0b499299fb612d2df/musique_ans_v1.0_dev.jsonl", "15fa63794d18a94ce12411aca6e2327e65b6e83b0b1490efab3f1962e48abf3b"),
    "swebench_lite": ("princeton-nlp/SWE-bench_Lite", "6ec7bb89b9342f664a54a6e0a6ea6501d3437cc2"),
    "classeval": ("FudanSELab/ClassEval", "fef204b34e221f207f47904ee660bb920d4c5d1d"),
    "polyglot": ("https://codeload.github.com/Aider-AI/polyglot-benchmark/tar.gz/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f", None),
}


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def fetch(dl):
    ctx = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or ("/etc/ssl/cert.pem" if os.path.exists("/etc/ssl/cert.pem") else None))
    os.makedirs(dl, exist_ok=True)
    urllib.request.urlretrieve  # noqa: B018 (stdlib only)
    with urllib.request.urlopen(PINS["musique"][0], context=ctx) as r, open(os.path.join(dl, "musique_ans_dev.jsonl"), "wb") as f:
        shutil.copyfileobj(r, f)
    for key, n in (("swebench_lite", 300), ("classeval", 100)):
        rows = []
        for off in range(0, n, 100):
            u = f"https://datasets-server.huggingface.co/rows?dataset={PINS[key][0]}&config=default&split=test&offset={off}&length=100"
            for attempt in range(5):
                try:
                    rows += [r["row"] for r in json.load(urllib.request.urlopen(u, context=ctx, timeout=60))["rows"]]
                    break
                except Exception:
                    time.sleep(3 * (attempt + 1))
        with open(os.path.join(dl, f"{key}.jsonl"), "w") as f:
            for r in rows:
                f.write(json.dumps(r) + "\n")
    tgz = os.path.join(dl, "polyglot.tar.gz")
    with urllib.request.urlopen(PINS["polyglot"][0], context=ctx) as r, open(tgz, "wb") as f:
        shutil.copyfileobj(r, f)
    with tarfile.open(tgz) as t:
        root = t.getmembers()[0].name.split("/")[0]
        t.extractall(dl, filter="data")
    shutil.rmtree(os.path.join(dl, "polyglot"), ignore_errors=True)
    os.rename(os.path.join(dl, root), os.path.join(dl, "polyglot"))


def jsonl(path):
    with open(path) as f:
        return [json.loads(l) for l in f if l.strip()]


def write_jsonl(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        for r in rows:
            f.write(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n")


def patch_files(patch):
    return sorted({m.group(2) for m in re.finditer(r"^diff --git a/(\S+) b/(\S+)$", patch, re.M)})


MUSIQUE_SELECTION = f"answerable dev questions ordered by sha256('{MUSIQUE_SALT}|' + id), first {MUSIQUE_N}"


def build_musique(dl):
    m = os.path.join(dl, "musique_ans_dev.jsonl")
    if sha(m) != PINS["musique"][1]:
        sys.exit("musique_ans_dev.jsonl does not match the pinned sha256")
    rows = [r for r in jsonl(m) if r.get("answerable", True)]
    rows.sort(key=lambda r: hashlib.sha256(f"{MUSIQUE_SALT}|{r['id']}".encode()).hexdigest())
    keep = [{"id": r["id"], "question": r["question"], "answer": r["answer"], "answer_aliases": r.get("answer_aliases", []), "paragraphs": [{"idx": p["idx"], "title": p["title"], "text": p["paragraph_text"], "is_supporting": p.get("is_supporting", False)} for p in r["paragraphs"]]} for r in rows[:MUSIQUE_N]]
    write_jsonl(os.path.join(HERE, "musique-ans", "tasks.jsonl"), keep)


def build_musique_only(dl):
    build_musique(dl)
    path = os.path.join(HERE, "SOURCES.json")
    sources = json.load(open(path))
    sources["musique-ans"]["selection"] = MUSIQUE_SELECTION
    sources["outputs_sha256"]["musique-ans/tasks.jsonl"] = sha(os.path.join(HERE, "musique-ans", "tasks.jsonl"))
    with open(path, "w") as f:
        json.dump(sources, f, indent=1, sort_keys=True)
        f.write("\n")
    print(json.dumps(sources["outputs_sha256"], indent=1))


def build(dl):
    out = {}
    build_musique(dl)

    sw = [{"instance_id": r["instance_id"], "repo": r["repo"], "base_commit": r["base_commit"], "created_at": r["created_at"], "version": r["version"], "problem_statement": r["problem_statement"], "gold_files": patch_files(r["patch"])} for r in jsonl(os.path.join(dl, "swebench_lite.jsonl"))]
    if len(sw) != 300:
        sys.exit(f"SWE-bench Lite: expected 300 rows, got {len(sw)}")
    write_jsonl(os.path.join(HERE, "swe-bench-lite-loc", "tasks.jsonl"), sorted(sw, key=lambda r: r["instance_id"]))

    def stdlib_only(r):
        imports = r["import_statement"] if isinstance(r["import_statement"], list) else [r["import_statement"]]
        code = "\n".join([*imports, r["solution_code"], r["test"]])
        mods = {m.split(".")[0] for m in re.findall(r"^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))", code, re.M) for m in m if m}
        return sorted(mods - set(STDLIB)) == []

    ce = [{"task_id": r["task_id"], "class_name": r["class_name"], "import_statement": r["import_statement"], "skeleton": r["skeleton"], "test": r["test"], "solution_code": r["solution_code"], "stdlib_only": stdlib_only(r)} for r in jsonl(os.path.join(dl, "classeval.jsonl"))]
    if len(ce) != 100:
        sys.exit(f"ClassEval: expected 100 rows, got {len(ce)}")
    write_jsonl(os.path.join(HERE, "classeval", "tasks.jsonl"), sorted(ce, key=lambda r: int(r["task_id"].split("_")[1])))

    src = os.path.join(dl, "polyglot", "python", "exercises", "practice")
    dst = os.path.join(HERE, "aider-polyglot-python")
    shutil.rmtree(dst, ignore_errors=True)
    for ex in sorted(os.listdir(src)):
        conf = json.load(open(os.path.join(src, ex, ".meta", "config.json")))
        files = conf["files"]
        for rel in [*files.get("solution", []), *files.get("test", []), *files.get("example", []), ".meta/config.json", ".docs/instructions.md", ".docs/instructions.append.md", ".docs/introduction.md"]:
            p = os.path.join(src, ex, rel)
            if os.path.exists(p):
                os.makedirs(os.path.dirname(os.path.join(dst, ex, rel)), exist_ok=True)
                shutil.copyfile(p, os.path.join(dst, ex, rel))

    for name in ("musique-ans/tasks.jsonl", "swe-bench-lite-loc/tasks.jsonl", "classeval/tasks.jsonl"):
        out[name] = sha(os.path.join(HERE, name))
    tree = hashlib.sha256()
    for dirpath, _, fns in sorted(os.walk(dst)):
        for fn in sorted(fns):
            p = os.path.join(dirpath, fn)
            tree.update(os.path.relpath(p, dst).encode() + b"\0" + open(p, "rb").read())
    out["aider-polyglot-python/"] = tree.hexdigest()
    sources = {
        "musique-ans": {"source": PINS["musique"][0], "sha256": PINS["musique"][1], "license": "CC BY 4.0 (Trivedi et al., TACL 2022)", "selection": MUSIQUE_SELECTION},
        "swe-bench-lite-loc": {"source": f"huggingface.co/datasets/{PINS['swebench_lite'][0]}@{PINS['swebench_lite'][1]} (test split)", "license": "MIT (Jimenez et al., ICLR 2024)", "derived": "gold_files = files touched by the gold patch; the patch itself is not vendored"},
        "classeval": {"source": f"huggingface.co/datasets/{PINS['classeval'][0]}@{PINS['classeval'][1]} (test split)", "license": "MIT (Du et al., 2023)"},
        "aider-polyglot-python": {"source": "github.com/Aider-AI/polyglot-benchmark@7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f python/exercises/practice", "license": "MIT (Exercism)"},
        "outputs_sha256": out,
    }
    with open(os.path.join(HERE, "SOURCES.json"), "w") as f:
        json.dump(sources, f, indent=1, sort_keys=True)
        f.write("\n")
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if a not in ("--fetch", "--only-musique")]
    if not args:
        sys.exit(__doc__)
    if "--only-musique" in sys.argv:
        build_musique_only(args[0])
        sys.exit(0)
    if "--fetch" in sys.argv:
        fetch(args[0])
    build(args[0])

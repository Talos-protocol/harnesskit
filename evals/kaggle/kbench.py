#!/usr/bin/env python3
"""Kaggle Benchmarks task runner, driven headless (stdlib only).

Kaggle runs a benchmark task notebook against the models we schedule and
supplies the model access itself (its model proxy, within the account's free
quota), so no credential ever goes into the task.

  python3 evals/kaggle/kbench.py push SLUG FILE.py [--dataset owner/slug ...]
  python3 evals/kaggle/kbench.py task SLUG                  # creation state
  python3 evals/kaggle/kbench.py run SLUG MODEL [MODEL ...] # e.g. gemini-3-flash-preview
  python3 evals/kaggle/kbench.py runs SLUG
  python3 evals/kaggle/kbench.py logs RUN_ID
  python3 evals/kaggle/kbench.py download RUN_ID DIR
  python3 evals/kaggle/kbench.py models
  python3 evals/kaggle/kbench.py lift EXPERIMENT [MODEL]   # push hk-<experiment> from tasks/lift_task.py; schedule if MODEL
"""

import io
import json
import os
import sys
import urllib.request
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kaggle import API, rpc, token, user  # noqa: E402

SVC = "benchmarks.BenchmarkTasksApiService/"


def slug_obj(slug):
    owner, _, name = slug.rpartition("/")
    return {"ownerSlug": owner or user(), "taskSlug": name}


def notebook(src):
    return json.dumps(
        {
            "cells": [{"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": src}],
            "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"}},
            "nbformat": 4,
            "nbformat_minor": 5,
        }
    )


def push(slug, file, datasets):
    body = {"slug": slug, "text": notebook(open(file).read())}
    if datasets:
        body["options"] = {"datasetDataSources": datasets}
    r = rpc(SVC + "CreateBenchmarkTask", body)
    print(json.dumps({k: r.get(k) for k in ("url", "error", "invalidDatasetSources", "options")}, indent=1))


def task(slug):
    r = rpc(SVC + "GetBenchmarkTask", {"slug": slug_obj(slug)})
    print(json.dumps({k: r.get(k) for k in ("creationState", "creationErrorMessage", "url", "versionNumber", "options")}, indent=1))
    return r


def run(slug, models):
    r = rpc(SVC + "BatchScheduleBenchmarkTaskRuns", {"taskSlugs": [slug_obj(slug)], "modelVersionSlugs": models})
    print(json.dumps(r, indent=1))


def runs(slug):
    r = rpc(SVC + "ListBenchmarkTaskRuns", {"taskSlug": slug_obj(slug), "pageSize": 50})
    for x in r.get("runs", []):
        print(x.get("id"), x.get("modelVersionSlug"), x.get("state"), x.get("startTime", ""), x.get("endTime", ""), (x.get("errorMessage") or "")[:200])
    return r.get("runs", [])


def logs(run_id):
    req = urllib.request.Request(API + SVC + "GetBenchmarkTaskRunLogs", data=json.dumps({"runId": int(run_id)}).encode(), method="POST", headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        text = r.read().decode(errors="replace")
    try:
        entries = json.loads(text)
        out = "".join(e.get("data", "") if isinstance(e, dict) else str(e) for e in entries) if isinstance(entries, list) else text
    except ValueError:
        out = text
    print(out)


def download(run_id, dest):
    req = urllib.request.Request(API + SVC + "DownloadBenchmarkTaskRunOutput", data=json.dumps({"runId": int(run_id)}).encode(), method="POST", headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        data = r.read()
    os.makedirs(dest, exist_ok=True)
    try:
        zipfile.ZipFile(io.BytesIO(data)).extractall(dest)
    except zipfile.BadZipFile:
        open(os.path.join(dest, "output.bin"), "wb").write(data)
    for dp, _, fs in os.walk(dest):
        for f in fs:
            print(os.path.join(dp, f))


def lift(experiment, model=None):
    """One Kaggle benchmark task per lift experiment, with the code snapshot dataset attached."""
    here = os.path.dirname(os.path.abspath(__file__))
    slug = "hk-" + experiment.replace("lift-", "").replace("-kaggle", "")
    src = open(os.path.join(here, "tasks", "lift_task.py")).read().replace("__EXPERIMENT__", experiment).replace("__TASK__", slug)
    tmp = os.path.join(here, "tasks", f".{slug}.py")
    open(tmp, "w").write(src)
    try:
        push(slug, tmp, [f"{user()}/harnesskit-code"])
    finally:
        os.remove(tmp)
    return slug


def models():
    r = rpc("benchmarks.BenchmarksApiService/ListBenchmarkModels", {})
    for m in r.get("benchmarkModels", []):
        print((m.get("version") or {}).get("slug"), "|", m.get("displayName"))


if __name__ == "__main__":
    a = sys.argv[1:]
    if not a:
        sys.exit(__doc__)
    cmd, rest = a[0], a[1:]
    if cmd == "push":
        ds = [rest[i + 1] for i, x in enumerate(rest) if x == "--dataset"]
        push(rest[0], rest[1], ds)
    elif cmd == "task":
        task(rest[0])
    elif cmd == "run":
        run(rest[0], rest[1:])
    elif cmd == "runs":
        runs(rest[0])
    elif cmd == "logs":
        logs(rest[0])
    elif cmd == "download":
        download(rest[0], rest[1])
    elif cmd == "lift":
        lift(rest[0], rest[1] if len(rest) > 1 else None)
    elif cmd == "models":
        models()
    else:
        sys.exit(__doc__)

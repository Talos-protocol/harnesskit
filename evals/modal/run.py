#!/usr/bin/env python3
"""Drive HarnessKit evals on Modal (see app.py). Run with Modal available, e.g.:

  uvx --from modal python evals/modal/run.py setup                 # create the endpoint-key secret (once)
  uvx --from modal python evals/modal/run.py deploy                # build images, deploy the app
  uvx --from modal python evals/modal/run.py ping                  # load the model, one tool-calling request
  uvx --from modal python evals/modal/run.py launch EXP [EXP ...] [--shards N] [--limit N]   # --limit is per shard
  uvx --from modal python evals/modal/run.py merge EXP [EXP ...]   # join shards, grade, analyze
  uvx --from modal python evals/modal/run.py status                # state and summary of launched runs
  uvx --from modal python evals/modal/run.py fetch EXP [EXP ...]   # results into evals/experiments/results/ (trajectories into .harness/modal/)
  uvx --from modal python evals/modal/run.py stop                  # stop the app (GPU scales to zero by itself after 15 idle minutes)

Credentials: MODAL_TOKEN_ID / MODAL_TOKEN_SECRET in the environment, or ~/.modal.toml.
"""

import json
import os
import secrets
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
CALLS = os.path.join(ROOT, ".harness", "modal", "calls.json")
APP = "harnesskit-evals"


def modal_cli(*args, **kw):
    return subprocess.run([sys.executable, "-m", "modal", *args], cwd=ROOT, **kw)


def load_calls():
    return json.load(open(CALLS)) if os.path.exists(CALLS) else {}


def save_calls(c):
    os.makedirs(os.path.dirname(CALLS), exist_ok=True)
    json.dump(c, open(CALLS, "w"), indent=1)


def setup():
    import modal

    try:
        modal.Secret.from_name("harnesskit-llm").hydrate()
        print("secret harnesskit-llm exists")
    except Exception:
        # A random key guarding our own endpoint; generated here, stored only in Modal.
        modal.Secret.objects.create("harnesskit-llm", {"MODAL_LLM_API_KEY": secrets.token_hex(24)})
        print("secret harnesskit-llm created")


def launch(experiments, limit, shards):
    import modal

    for e in experiments:
        if not os.path.exists(os.path.join(ROOT, "evals", "experiments", f"{e}.json")):
            sys.exit(f"no pre-registration evals/experiments/{e}.json")
    fn = modal.Function.from_name(APP, "run_shard")
    calls = load_calls()
    for e in experiments:
        ids = [fn.spawn(e, i, shards, limit).object_id for i in range(shards)]
        calls[e] = {"call_ids": ids, "shards": shards, "limit": limit}
        print(f"launched {e}: {shards} shard(s)")
    save_calls(calls)


def status():
    import modal

    for e, c in load_calls().items():
        done, running, failed, trials = 0, 0, [], 0
        for cid in c["call_ids"]:
            try:
                r = modal.FunctionCall.from_id(cid).get(timeout=0)
                done += 1
                trials += r.get("trials", 0)
                if r.get("exit") != 0:
                    failed.append(f"shard {r.get('shard')} exit {r.get('exit')}: {r.get('log_tail', '')[-300:]}")
            except TimeoutError:
                running += 1
            except Exception as ex:
                failed.append(f"{type(ex).__name__}: {str(ex)[:200]}")
        print(f"== {e}: {done}/{c['shards']} shards finished, {running} running, {trials} trials recorded by finished shards")
        for f in failed:
            print("   !", f)


def merge(experiments):
    import modal

    fn = modal.Function.from_name(APP, "merge")
    for e in experiments:
        r = fn.remote(e)
        print(f"== {e}: merged {r['shards']} shard(s), exit {r['exit']}")
        print(json.dumps(r["summary"], indent=1))
        print(r["log_tail"][-2500:])


def fetch(experiments):
    for e in experiments:
        tmp = os.path.join(ROOT, ".harness", "modal", "fetch")
        os.makedirs(tmp, exist_ok=True)
        modal_cli("volume", "get", "--force", "harnesskit-results", f"/{e}", tmp, check=False)
        modal_cli("volume", "get", "--force", "harnesskit-results", f"/{e}.log", tmp, check=False)
        src = os.path.join(tmp, e)
        dst = os.path.join(ROOT, "evals", "experiments", "results", e)
        if not os.path.isdir(src):
            print(f"{e}: nothing on the volume yet")
            continue
        os.makedirs(dst, exist_ok=True)
        for name in ("trials.jsonl", "grades.jsonl", "results.json", "prereg.lock.json"):
            p = os.path.join(src, name)
            if os.path.exists(p):
                with open(p, "rb") as a, open(os.path.join(dst, name), "wb") as b:
                    b.write(a.read())
        print(f"{e}: results in {dst}; trajectories and log in {tmp}")


if __name__ == "__main__":
    a = sys.argv[1:]
    cmd = a[0] if a else ""
    if cmd == "setup":
        setup()
    elif cmd == "deploy":
        sys.exit(modal_cli("deploy", "evals/modal/app.py").returncode)
    elif cmd == "ping":
        import modal

        print(json.dumps(modal.Function.from_name(APP, "ping_model").remote(), indent=1))
    elif cmd == "launch" and len(a) > 1:
        opt = lambda k, d: int(a[a.index(k) + 1]) if k in a else d  # noqa: E731
        names = [x for i, x in enumerate(a[1:], start=1) if not x.startswith("--") and a[i - 1] not in ("--limit", "--shards")]
        launch(names, opt("--limit", 0), opt("--shards", 1))
    elif cmd == "merge" and len(a) > 1:
        merge(a[1:])
    elif cmd == "status":
        status()
    elif cmd == "fetch" and len(a) > 1:
        fetch(a[1:])
    elif cmd == "stop":
        sys.exit(modal_cli("app", "stop", "--yes", APP).returncode)
    else:
        sys.exit(__doc__)

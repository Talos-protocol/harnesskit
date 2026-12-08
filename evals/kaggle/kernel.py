"""HarnessKit lift experiments on a Kaggle CPU kernel, with Kaggle's own models (pushed by evals/kaggle/kaggle.py).

Models come from the Kaggle model proxy (free quota): the kernel reads the
owner's Kaggle API token from the Kaggle secret KAGGLE_API_TOKEN, mints a
2-hour proxy key (models.ModelProxyApiService/CreateDefaultModelProxyToken),
writes it to a mode-600 file that HarnessKit's `kaggle` model profile re-reads
on every call, and renews it every 30 minutes. No model API keys.

The code is the attached private dataset (a `git archive` of one commit; its sha
in COMMIT). Experiments run in order; each is resumable, so a kernel that stops
on quota or on Kaggle's 12-hour limit continues where it left off when pushed
again with the previous results attached.

Outputs in /kaggle/working: STATUS, run.log, quota.json, results/<experiment>/,
trajectories-<experiment>.tar.gz.
"""

import glob
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request

EXPERIMENTS = __EXPERIMENTS__  # filled in by kaggle.py
W = "/kaggle/working"
REPO = "/root/harnesskit"
NODE = "/opt/node"
CREDS = "/root/.hk/model-proxy.json"
SESSION_LIMIT_S = 11.5 * 3600
MIN_DAILY_USD = 0.75
T0 = time.time()


def status(s):
    with open(f"{W}/STATUS", "w") as f:
        f.write(s + "\n")
    print(f"STATUS {s}", flush=True)


def sh(cmd, **kw):
    print("+", cmd, flush=True)
    return subprocess.run(cmd, shell=True, check=True, **kw)


def secret(name):
    try:
        from kaggle_secrets import UserSecretsClient

        return UserSecretsClient().get_secret(name)
    except Exception as e:
        print(f"no secret {name}: {type(e).__name__}", flush=True)
        return None


def rpc(token, method, body=None):
    req = urllib.request.Request("https://api.kaggle.com/v1/" + method, data=json.dumps(body or {}).encode(), method="POST", headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"{}")


def mint(token):
    r = rpc(token, "models.ModelProxyApiService/CreateDefaultModelProxyToken")
    os.makedirs(os.path.dirname(CREDS), exist_ok=True)
    tmp = CREDS + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, stat.S_IRUSR | stat.S_IWUSR)
    os.write(fd, json.dumps({"baseUri": r["baseUri"], "token": r["token"], "expiryTime": r.get("expiryTime")}).encode())
    os.close(fd)
    os.replace(tmp, CREDS)  # atomic: a reader never sees a half-written file
    return r.get("expiryTime")


def renew_forever(token):
    while True:
        time.sleep(30 * 60)
        try:
            print(f"proxy key renewed, expires {mint(token)}", flush=True)
        except Exception as e:
            print(f"proxy key renewal failed: {type(e).__name__}", flush=True)


def daily_left(token):
    q = rpc(token, "models.ModelProxyApiService/GetModelProxyQuotas")
    with open(f"{W}/quota.json", "w") as f:
        json.dump(q, f, indent=1)
    for b in q.get("quotaBalances", []):
        if b.get("refillPeriod") == "DAILY":
            return float(b.get("totalQuotaAllowed", 0)) - float(b.get("quotaUsed", 0))
    return 0.0


def install_node():
    base = "https://nodejs.org/dist/latest-v22.x/"
    sums = urllib.request.urlopen(base + "SHASUMS256.txt").read().decode()
    name = next(l.split()[1] for l in sums.splitlines() if l.endswith("-linux-x64.tar.xz"))
    sh(f"curl -fsSL {base}{name} -o /tmp/node.tar.xz && mkdir -p {NODE} && tar -xJf /tmp/node.tar.xz -C {NODE} --strip-components=1")


def restore_previous_results():
    """Results from an earlier session, attached as this kernel's own previous output, so runs resume."""
    for d in glob.glob("/kaggle/input/**/results/*/trials.jsonl", recursive=True):
        exp = os.path.basename(os.path.dirname(d))
        dst = f"{REPO}/evals/experiments/results/{exp}"
        if not os.path.exists(f"{dst}/trials.jsonl"):
            shutil.copytree(os.path.dirname(d), dst, dirs_exist_ok=True)
            print(f"resumed {exp} from a previous session", flush=True)


def main():
    status("STARTING")
    kgat = secret("KAGGLE_API_TOKEN")
    if not kgat:
        status("NO_SECRET")
        return
    roots = [os.path.dirname(os.path.dirname(p)) for p in glob.glob("/kaggle/input/**/ts/package.json", recursive=True)]
    if not roots:
        status("NO_CODE")
        return
    print(f"proxy key expires {mint(kgat)}", flush=True)
    threading.Thread(target=renew_forever, args=(kgat,), daemon=True).start()

    install_node()
    env = {**os.environ, "PATH": f"{NODE}/bin:" + os.environ["PATH"], "MODEL_PROXY_CREDENTIALS_FILE": CREDS, "HK_PYTHON": "python3", "HK_REPO_CACHE": "/root/.cache/harnesskit/repos"}
    for k in ("KAGGLE_API_TOKEN", "KAGGLE_USER_SECRETS_TOKEN", "KAGGLE_API_V1_TOKEN", "KAGGLE_DATA_PROXY_TOKEN"):
        env.pop(k, None)  # nothing secret reaches the agents' shell except through the creds file the adapter reads
    sh("npm i -g --silent pnpm@9", env=env)
    sh("python3 -m pytest --version || pip install -q pytest", env=env)
    sh('git config --global user.email eval@example.com && git config --global user.name eval && git config --global init.defaultBranch main', env=env)
    shutil.copytree(roots[0], REPO, dirs_exist_ok=True)
    for c in glob.glob("/kaggle/input/**/COMMIT", recursive=True)[:1]:
        shutil.copy(c, f"{W}/COMMIT")
    restore_previous_results()

    log = f"{W}/run.log"

    def run(cmd, timeout=None):
        print("+", cmd, flush=True)
        with open(log, "a") as f:
            try:
                return subprocess.run(["bash", "-c", cmd], cwd=REPO, env=env, stdout=f, stderr=subprocess.STDOUT, timeout=timeout).returncode
            except subprocess.TimeoutExpired:
                f.write(f"[timeout after {timeout}s] {cmd}\n")
                return 124

    status("INSTALLING")
    if run("cd ts && pnpm install --frozen-lockfile --silent") != 0:
        status("INSTALL_FAILED")
        return
    run("git init -q && git add -A && git commit -qm snapshot")

    for e in EXPERIMENTS:
        f = f"evals/experiments/{e}.json"
        left = daily_left(kgat)
        remaining_s = SESSION_LIMIT_S - (time.time() - T0)
        if left < MIN_DAILY_USD:
            status(f"QUOTA_PAUSED before {e} (${left:.2f} left today)")
            break
        if remaining_s < 1800:
            status(f"SESSION_LIMIT before {e}")
            break
        status(f"RUNNING {e} (${left:.2f} left today)")
        run(f"node ts/src/evals/cli.ts lift plan {f}")
        rc = run(f"node ts/src/evals/cli.ts lift run {f}", timeout=int(remaining_s - 900))
        for step in ("grade", "analyze"):
            run(f"node ts/src/evals/cli.ts lift {step} {f}")
        with open(log, "a") as lf:
            lf.write(f"[{e}] run exit={rc}\n")
        src = f"{REPO}/evals/experiments/results/{e}"
        if os.path.isdir(src):
            shutil.copytree(src, f"{W}/results/{e}", ignore=shutil.ignore_patterns("workspaces"), dirs_exist_ok=True)
            ws = f"{src}/workspaces"
            if os.path.isdir(ws):
                with tarfile.open(f"{W}/trajectories-{e}.tar.gz", "w:gz") as t:
                    t.add(ws, arcname=f"{e}/workspaces", filter=lambda ti: None if "/repo/" in ti.name and "/.harness/" not in ti.name else ti)
    else:
        daily_left(kgat)
        status("DONE")


if __name__ == "__main__":
    try:
        main()
    except Exception as ex:
        status(f"FAILED {type(ex).__name__}: {str(ex)[:300]}")
        sys.exit(1)

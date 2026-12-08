# %%
# HarnessKit lift experiment __EXPERIMENT__, run by Kaggle Benchmarks' task runner.
# Kaggle supplies the scheduled model through its model proxy (MODEL_PROXY_URL / MODEL_PROXY_API_KEY);
# HarnessKit's `kaggle` model profile calls it for both arms. No credential is put into this task.
import glob
import json
import os
import shutil
import stat
import subprocess
import tarfile
import urllib.request

import kaggle_benchmarks as kbench

EXPERIMENT = "__EXPERIMENT__"
W = "/kaggle/working"
REPO = "/tmp/harnesskit"
NODE = "/tmp/node"
CREDS = "/tmp/hk-secrets/model-proxy.json"


def sh(cmd, env=None, log=None, timeout=None):
    print("+", cmd, flush=True)
    if log:
        with open(log, "a") as f:
            try:
                return subprocess.run(["bash", "-c", cmd], cwd=REPO, env=env, stdout=f, stderr=subprocess.STDOUT, timeout=timeout).returncode
            except subprocess.TimeoutExpired:
                f.write(f"[timeout] {cmd}\n")
                return 124
    return subprocess.run(["bash", "-c", cmd], env=env, check=True).returncode


def status(s):
    open(f"{W}/STATUS", "w").write(s + "\n")
    print("STATUS", s, flush=True)


@kbench.task(name="__TASK__", description="HarnessKit lift: __EXPERIMENT__ (bare vs. harnessed, same model)")
def hk_lift(llm) -> None:
    os.makedirs(W, exist_ok=True)
    model = os.environ.get("LLM_DEFAULT") or os.environ.get("KAGGLE_AGENT_LLM", "")
    exp = json.load(open(glob.glob(f"/kaggle/input/**/evals/experiments/{EXPERIMENT}.json", recursive=True)[0]))
    want = exp["models"][0].split("openai-compatible:kaggle/", 1)[-1]
    if model != want:
        status(f"WRONG_MODEL scheduled {model}, registered {want}")
        kbench.assertions.assert_true(False, expectation=f"run with the registered model {want}")
        return

    # The proxy key goes into a mode-600 file the adapter re-reads; it is removed from the
    # environment so the agents' shell never sees it.
    os.makedirs(os.path.dirname(CREDS), exist_ok=True)
    fd = os.open(CREDS, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, stat.S_IRUSR | stat.S_IWUSR)
    os.write(fd, json.dumps({"baseUri": os.environ["MODEL_PROXY_URL"], "token": os.environ["MODEL_PROXY_API_KEY"]}).encode())
    os.close(fd)
    env = {k: v for k, v in os.environ.items() if not any(s in k for s in ("TOKEN", "API_KEY", "SECRET"))}

    status("INSTALLING")
    base = "https://nodejs.org/dist/latest-v22.x/"
    name = next(l.split()[1] for l in urllib.request.urlopen(base + "SHASUMS256.txt").read().decode().splitlines() if l.endswith("-linux-x64.tar.xz"))
    sh(f"curl -fsSL {base}{name} -o /tmp/node.tar.xz && mkdir -p {NODE} && tar -xJf /tmp/node.tar.xz -C {NODE} --strip-components=1")
    env.update({"PATH": f"{NODE}/bin:" + env["PATH"], "MODEL_PROXY_CREDENTIALS_FILE": CREDS, "HK_PYTHON": "python3", "HK_REPO_CACHE": "/tmp/hk-repos", "HOME": env.get("HOME", "/tmp")})
    sh("python3 -m pytest --version >/dev/null 2>&1 || python3 -m pip install -q pytest", env=env)
    sh("command -v python >/dev/null || ln -sf \"$(command -v python3)\" /usr/local/bin/python || true", env=env)
    sh("npm i -g --silent pnpm@9 && git config --global user.email eval@example.com && git config --global user.name eval && git config --global init.defaultBranch main", env=env)
    root = os.path.dirname(os.path.dirname(glob.glob("/kaggle/input/**/ts/package.json", recursive=True)[0]))
    shutil.copytree(root, REPO, dirs_exist_ok=True)
    for c in glob.glob("/kaggle/input/**/COMMIT", recursive=True)[:1]:
        shutil.copy(c, f"{W}/COMMIT")
    log = f"{W}/run.log"
    if sh("cd ts && pnpm install --frozen-lockfile --silent", env=env, log=log) != 0:
        status("INSTALL_FAILED")
        kbench.assertions.assert_true(False, expectation="dependencies install")
        return
    sh("git init -q && git add -A && git commit -qm snapshot", env=env, log=log)

    status(f"RUNNING {EXPERIMENT} on {model}")
    f = f"evals/experiments/{EXPERIMENT}.json"
    sh(f"node ts/src/evals/cli.ts lift plan {f}", env=env, log=log)
    rc = sh(f"node ts/src/evals/cli.ts lift run {f}", env=env, log=log)
    sh(f"node ts/src/evals/cli.ts lift grade {f}", env=env, log=log)
    sh(f"node ts/src/evals/cli.ts lift analyze {f}", env=env, log=log)
    src = f"{REPO}/evals/experiments/results/{EXPERIMENT}"
    if os.path.isdir(src):
        shutil.copytree(src, f"{W}/results/{EXPERIMENT}", ignore=shutil.ignore_patterns("workspaces"), dirs_exist_ok=True)
        if os.path.isdir(f"{src}/workspaces"):
            with tarfile.open(f"{W}/trajectories-{EXPERIMENT}.tar.gz", "w:gz") as t:
                t.add(f"{src}/workspaces", arcname=f"{EXPERIMENT}/workspaces", filter=lambda ti: None if "/repo/" in ti.name and "/.harness/" not in ti.name else ti)
    summary = open(log).read()[-4000:]
    print(summary, flush=True)
    status(f"DONE {EXPERIMENT} run_exit={rc}")
    kbench.assertions.assert_true(os.path.exists(f"{W}/results/{EXPERIMENT}/results.json"), expectation="the experiment wrote its results")


hk_lift.run(kbench.llm)

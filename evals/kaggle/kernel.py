"""HarnessKit lift experiments on a Kaggle CPU kernel (pushed by evals/kaggle/kaggle.py).

Runs Claude Code bare vs. harnessed for the pre-registered experiments listed in
EXPERIMENTS, as a non-root user (Claude Code refuses bypassPermissions as root),
authenticated by the Kaggle secret CLAUDE_CODE_OAUTH_TOKEN (from `claude
setup-token`). No model API keys. The code is the attached private dataset's
harnesskit.tar.gz (`git archive` of one commit; its sha is in COMMIT).

Outputs in /kaggle/working: STATUS, run.log, results/<experiment>/ (trials,
grades, results, prereg lock) and trajectories-<experiment>.tar.gz.
"""

import glob
import os
import shutil
import subprocess
import sys
import tarfile
import urllib.request

EXPERIMENTS = __EXPERIMENTS__  # filled in by kaggle.py
CLAUDE_CODE_VERSION = "2.1.337"  # same as the Colab coding pilot
W = "/kaggle/working"
HOME = "/home/bench"
REPO = f"{HOME}/harnesskit"
NODE = "/opt/node"


def status(s):
    with open(f"{W}/STATUS", "w") as f:
        f.write(s + "\n")
    print(f"STATUS {s}", flush=True)


def sh(cmd, **kw):
    print("+", cmd, flush=True)
    return subprocess.run(cmd, shell=True, check=True, **kw)


def secret():
    try:
        from kaggle_secrets import UserSecretsClient

        return UserSecretsClient().get_secret("CLAUDE_CODE_OAUTH_TOKEN")
    except Exception as e:  # not attached to this kernel, or not defined
        print(f"no secret: {type(e).__name__}", flush=True)
        return None


def install_node():
    base = "https://nodejs.org/dist/latest-v22.x/"
    sums = urllib.request.urlopen(base + "SHASUMS256.txt").read().decode()
    name = next(l.split()[1] for l in sums.splitlines() if l.endswith("-linux-x64.tar.xz"))
    sh(f"curl -fsSL {base}{name} -o /tmp/node.tar.xz && mkdir -p {NODE} && tar -xJf /tmp/node.tar.xz -C {NODE} --strip-components=1")
    sh(f"{NODE}/bin/node --version")


def main():
    status("STARTING")
    tok = secret()
    if not tok:
        status("NO_SECRET")
        return
    # Kaggle unpacks the uploaded harnesskit.tar.gz into <dataset>/harnesskit/.
    roots = [os.path.dirname(os.path.dirname(p)) for p in glob.glob("/kaggle/input/**/ts/package.json", recursive=True)]
    tars = glob.glob("/kaggle/input/**/harnesskit.tar.gz", recursive=True)
    if not roots and not tars:
        status("NO_CODE")
        return

    install_node()
    env0 = {**os.environ, "PATH": f"{NODE}/bin:" + os.environ["PATH"]}
    sh(f"npm i -g --silent @anthropic-ai/claude-code@{CLAUDE_CODE_VERSION} pnpm@9", env=env0)
    sh("id bench || useradd -m -s /bin/bash bench")
    if roots:
        shutil.copytree(roots[0], REPO, dirs_exist_ok=True)
    else:
        os.makedirs(REPO, exist_ok=True)
        with tarfile.open(tars[0]) as t:
            t.extractall(REPO, filter="data")
    for commit in glob.glob("/kaggle/input/**/COMMIT", recursive=True)[:1]:
        shutil.copy(commit, f"{W}/COMMIT")
    sh(f"chown -R bench:bench {HOME}")

    env = {
        "PATH": f"{NODE}/bin:/usr/local/bin:/usr/bin:/bin",
        "HOME": HOME,
        "USER": "bench",
        "LANG": "C.UTF-8",
        "CLAUDE_CODE_OAUTH_TOKEN": tok,  # env only: never on a command line or on disk
        "DISABLE_AUTOUPDATER": "1",
    }

    def bench(cmd, log):
        print("+ [bench]", cmd, flush=True)
        with open(log, "a") as f:
            return subprocess.run(["bash", "-c", cmd], cwd=REPO, env=env, user="bench", group="bench", stdout=f, stderr=subprocess.STDOUT).returncode

    log = f"{W}/run.log"
    status("INSTALLING")
    for d in ("ts", "cli"):
        if bench(f"cd {d} && pnpm install --frozen-lockfile --silent", log) != 0:
            status(f"INSTALL_FAILED {d}")
            return
    bench("git init -q && git add -A && git -c user.email=k@k -c user.name=k commit -qm snapshot", log)
    bench("claude --version", log)

    for e in EXPERIMENTS:
        f = f"evals/experiments/{e}.json"
        status(f"RUNNING {e}")
        for step in ("plan", "run", "grade", "analyze"):
            rc = bench(f"node ts/src/evals/cli.ts lift {step} {f}", log)
            with open(log, "a") as lf:
                lf.write(f"[{e}] {step} exit={rc}\n")
        src = f"{REPO}/evals/experiments/results/{e}"
        if os.path.isdir(src):
            shutil.copytree(src, f"{W}/results/{e}", ignore=shutil.ignore_patterns("workspaces"), dirs_exist_ok=True)
            ws = f"{src}/workspaces"
            if os.path.isdir(ws):
                with tarfile.open(f"{W}/trajectories-{e}.tar.gz", "w:gz") as t:
                    t.add(ws, arcname=f"{e}/workspaces")
    status("DONE")


if __name__ == "__main__":
    try:
        main()
    except Exception as ex:
        status(f"FAILED {type(ex).__name__}: {ex}")
        sys.exit(1)

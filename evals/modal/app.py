"""HarnessKit evals on Modal: an open-weight model on one GPU, experiments in CPU containers.

  serve           vLLM OpenAI-compatible server for MODEL on one GPU (scales to zero when idle).
                  HarnessKit's `modal` model profile calls it: MODAL_LLM_URL + MODAL_LLM_API_KEY.
  ping_model      one tool-calling request: proves the server and its tool-call parser work.
  run_shard       runs one shard of a pre-registered lift experiment from the code baked into
                  the image; shards run in parallel against the one GPU. Results and
                  trajectories go to the Volume `harnesskit-results`, so a rerun resumes.
  merge           joins the shards, grades and analyzes.

No model API keys: the only secret is a random key guarding our own endpoint
(Modal secret `harnesskit-llm`, created by evals/modal/run.py).

Deploy and drive with evals/modal/run.py (deploy, ping, launch, status, merge, fetch).
"""

import os
import subprocess

import modal

MODEL = os.environ.get("HK_MODAL_MODEL", "Qwen/Qwen3-Coder-30B-A3B-Instruct")
# ~61 GB of weights in bf16: an 80 GB card. Override with HK_MODAL_GPU (e.g. H100).
GPU = os.environ.get("HK_MODAL_GPU", "A100-80GB")
TOOL_PARSER = os.environ.get("HK_MODAL_TOOL_PARSER", "qwen3_coder")  # Qwen3-Coder emits <tool_call><function=...> XML, not hermes JSON
MAX_MODEL_LEN = int(os.environ.get("HK_MODAL_MAX_MODEL_LEN", "100000"))
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def _commit() -> str:
    try:
        return subprocess.check_output(["git", "-C", REPO, "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return os.environ.get("HK_COMMIT", "unknown")


app = modal.App("harnesskit-evals")
hf_cache = modal.Volume.from_name("harnesskit-hf-cache", create_if_missing=True)
results = modal.Volume.from_name("harnesskit-results", create_if_missing=True)
llm_secret = modal.Secret.from_name("harnesskit-llm")
CONFIG = {"HK_MODAL_MODEL": MODEL, "HK_MODAL_GPU": GPU, "HK_MODAL_TOOL_PARSER": TOOL_PARSER, "HK_MODAL_MAX_MODEL_LEN": str(MAX_MODEL_LEN)}

# A CUDA "devel" base, as in Modal's own vLLM example: vLLM compiles some GPU ops at start
# (flashinfer) and needs nvcc and headers that match its wheels. A plain debian image crashed there.
vllm_image = (
    modal.Image.from_registry(os.environ.get("HK_MODAL_CUDA_IMAGE", "nvidia/cuda:12.8.0-devel-ubuntu22.04"), add_python="3.12")
    .entrypoint([])
    .uv_pip_install("vllm", "huggingface_hub[hf_transfer]")
    .env({"HF_HUB_ENABLE_HF_TRANSFER": "1", **CONFIG})
)

NODE = (
    "V=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o 'node-v[0-9.]*-linux-x64.tar.xz' | head -1) && "
    "curl -fsSL https://nodejs.org/dist/latest-v22.x/$V | tar -xJ -C /usr/local --strip-components=1 && node --version && npm i -g --silent pnpm@9"
)
# The Rust engine (context and memory, docs 20-21) the harnesses run on, built in its own layer from
# rust/ alone, so it is rebuilt only when the Rust sources change. No fallback: without it the
# harnesses would lose memory, the code index and triage localization.
RUSTUP = "curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable"
runner_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git", "curl", "xz-utils", "ca-certificates", "build-essential")
    .run_commands(NODE, "ln -sf $(command -v python3) /usr/local/bin/python || true", RUSTUP)
    .uv_pip_install("pytest")
    .add_local_dir(os.path.join(REPO, "rust"), "/engine-src", copy=True, ignore=["target", "**/target"])
    .run_commands("cd /engine-src && $HOME/.cargo/bin/cargo build --locked --release -p hk-engine -p hk-harness && install -m 755 target/release/hk-engine target/release/harnesskit /usr/local/bin/ && rm -rf target && hk-engine --version && harnesskit --version")
    .env({"HK_COMMIT": _commit(), "HK_PYTHON": "python3", "HK_REPO_CACHE": "/tmp/hk-repos", "HK_ENGINE_BIN": "/usr/local/bin/hk-engine", "HARNESSKIT_BIN": "/usr/local/bin/harnesskit", "HK_ENGINE_AUTOBUILD": "0", **CONFIG})
    .add_local_dir(
        REPO,
        "/repo",
        copy=True,
        ignore=["**/node_modules", ".git", ".harness", "**/.harness", "site", "rust/target", "**/__pycache__", "evals/experiments/results", "evals/external/swt-bench-lite/cache", "**/dist"],
    )
    .run_commands(
        "cd /repo/ts && pnpm install --frozen-lockfile --silent",
        "git config --global user.email eval@example.com && git config --global user.name eval && git config --global init.defaultBranch main",
        "cd /repo && git init -q && git add -A && git commit -qm snapshot",
    )
)


@app.function(image=vllm_image, gpu=GPU, volumes={"/root/.cache/huggingface": hf_cache}, secrets=[llm_secret], scaledown_window=900, timeout=24 * 3600, max_containers=1)
@modal.concurrent(max_inputs=64)
@modal.web_server(port=8000, startup_timeout=45 * 60)
def serve():
    cmd = [
        "vllm", "serve", MODEL,
        "--host", "0.0.0.0", "--port", "8000",
        "--served-model-name", MODEL,
        "--api-key", os.environ["MODAL_LLM_API_KEY"],
        "--enable-auto-tool-choice", "--tool-call-parser", TOOL_PARSER,
        "--max-model-len", str(MAX_MODEL_LEN),
        "--gpu-memory-utilization", "0.95",
        "--enable-prompt-tokens-details",  # report cached prompt tokens, so fresh prefill can be measured
    ]  # fmt: skip
    print("starting:", " ".join(c if "API" not in c and c != os.environ["MODAL_LLM_API_KEY"] else "<key>" for c in cmd), flush=True)
    proc = subprocess.Popen(cmd)

    # If the server dies (bad flag, out of memory), end the container so callers see a failure instead of waiting on a dead port.
    import threading

    def watch():
        code = proc.wait()
        print(f"vllm exited with code {code}; stopping the container", flush=True)
        os._exit(1)

    threading.Thread(target=watch, daemon=True).start()


def _wait_ready(max_minutes: int = 50) -> str:
    """Block until the model server answers its health check. Modal's web endpoints
    redirect (303) any request that waits more than 150 s, which a cold start does,
    so poll with short requests instead of holding one open."""
    import time
    import urllib.error
    import urllib.request

    url = serve.get_web_url().rstrip("/")
    deadline = time.time() + max_minutes * 60
    last = ""
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(urllib.request.Request(url + "/health"), timeout=120) as r:
                if r.status == 200:
                    return url
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
        except Exception as e:
            last = type(e).__name__
        time.sleep(10)
    raise RuntimeError(f"model server not ready after {max_minutes} min (last: {last})")


def _llm_env() -> dict:
    return {**os.environ, "MODAL_LLM_URL": _wait_ready()}


@app.function(image=runner_image, secrets=[llm_secret], timeout=60 * 60)
def ping_model() -> dict:
    """One chat request with a tool: is the server up, and does it return a structured tool call?"""
    import json
    import urllib.request

    import time

    t0 = time.time()
    url = _wait_ready() + "/v1/chat/completions"
    ready_s = round(time.time() - t0)
    body = {
        "model": MODEL,
        "max_tokens": 200,
        "messages": [{"role": "user", "content": "What is 2+3? Use the add tool."}],
        "tools": [{"type": "function", "function": {"name": "add", "description": "Add two numbers", "parameters": {"type": "object", "properties": {"a": {"type": "number"}, "b": {"type": "number"}}, "required": ["a", "b"]}}}],
    }
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Authorization": f"Bearer {os.environ['MODAL_LLM_API_KEY']}", "Content-Type": "application/json"})
    t1 = time.time()
    with urllib.request.urlopen(req, timeout=140) as r:
        d = json.loads(r.read())
    m = d["choices"][0]["message"]
    return {"ready_after_s": ready_s, "request_s": round(time.time() - t1, 1), "model": d.get("model"), "finish_reason": d["choices"][0].get("finish_reason"), "tool_calls": m.get("tool_calls"), "content": (m.get("content") or "")[:200], "usage": d.get("usage")}


def _lift(log: str, env: dict, *args: str) -> int:
    with open(log, "a") as out:
        out.write(f"\n$ lift {' '.join(args)}  (commit {os.environ.get('HK_COMMIT', '?')[:12]}, model {MODEL})\n")
        out.flush()
        return subprocess.run(["node", "ts/src/evals/cli.ts", "lift", *args], cwd="/repo", env=env, stdout=out, stderr=subprocess.STDOUT).returncode


def _summary(experiment: str) -> dict:
    import json

    path = f"/results/{experiment}/results.json"
    if not os.path.exists(path):
        return {}
    r = json.load(open(path))
    keep = ("trials", "passed", "resolve_rate", "resolve_rate_ci95", "errors", "mean_tokens", "mean_wall_s")
    return {"status": r.get("status"), "recorded": r["analysis"].get("recorded_trials"), "expected": r["analysis"].get("expected_trials"), "conditions": {k: {c: {x: v.get(x) for x in keep} for c, v in cs.items()} for k, cs in r["analysis"]["conditions"].items()}}


@app.function(image=runner_image, volumes={"/results": results}, secrets=[llm_secret], timeout=24 * 3600, cpu=2, memory=4096)
def run_shard(experiment: str, index: int = 0, count: int = 1, limit: int = 0) -> dict:
    """Run shard `index` of `count` of one lift experiment (resumable: its results root is on the Volume)."""
    env = _llm_env()
    f = f"evals/experiments/{experiment}.json"
    root = f"/results/shards/{experiment}/{index}-of-{count}"
    os.makedirs(root, exist_ok=True)
    log = f"{root}/run.log"
    code = _lift(log, env, "run", f, "--results-root", root, "--shard", f"{index}/{count}", "--allow-partial", *(["--limit", str(limit)] if limit else []))
    results.commit()
    trials = f"{root}/{experiment}/trials.jsonl"
    n = sum(1 for _ in open(trials)) if os.path.exists(trials) else 0
    return {"experiment": experiment, "shard": f"{index}/{count}", "exit": code, "trials": n, "log_tail": open(log).read()[-1500:]}


@app.function(image=runner_image, volumes={"/results": results}, secrets=[llm_secret], timeout=6 * 3600, cpu=2, memory=4096)
def merge(experiment: str) -> dict:
    """Join every shard of the experiment into /results/<experiment>, grade and analyze."""
    results.reload()
    base = f"/results/shards/{experiment}"
    roots = sorted(os.path.join(base, d) for d in os.listdir(base)) if os.path.isdir(base) else []
    log = f"/results/{experiment}.log"
    args = ["merge", f"evals/experiments/{experiment}.json", "--results-root", "/results"]
    for r in roots:
        args += ["--from", r]
    code = _lift(log, _llm_env(), *args)
    results.commit()
    return {"experiment": experiment, "shards": len(roots), "exit": code, "summary": _summary(experiment), "log_tail": open(log).read()[-3500:]}

"""HarnessKit evals on Modal: an open-weight model on one GPU, experiments in CPU containers.

  serve           vLLM OpenAI-compatible server for MODEL on one GPU (scales to zero when idle).
                  HarnessKit's `modal` model profile calls it: MODAL_LLM_URL + MODAL_LLM_API_KEY.
  ping_model      one tool-calling request: proves the server and its tool-call parser work.
  run_experiment  runs one pre-registered lift experiment (plan, run, grade, analyze) from the
                  code baked into the image; results and trajectories go to the Volume
                  `harnesskit-results`, so a rerun resumes and nothing is lost on a timeout.

No model API keys: the only secret is a random key guarding our own endpoint
(Modal secret `harnesskit-llm`, created by evals/modal/run.py).

Deploy and drive with evals/modal/run.py (deploy, ping, launch, status, fetch).
"""

import os
import subprocess

import modal

MODEL = os.environ.get("HK_MODAL_MODEL", "Qwen/Qwen3-Coder-30B-A3B-Instruct")
# ~61 GB of weights in bf16: an 80 GB card. Override with HK_MODAL_GPU (e.g. H100).
GPU = os.environ.get("HK_MODAL_GPU", "A100-80GB")
TOOL_PARSER = os.environ.get("HK_MODAL_TOOL_PARSER", "hermes")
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

vllm_image = (
    modal.Image.debian_slim(python_version="3.12")
    .uv_pip_install("vllm", "huggingface_hub[hf_transfer]")
    .env({"HF_HUB_ENABLE_HF_TRANSFER": "1", **CONFIG})
)

NODE = (
    "V=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o 'node-v[0-9.]*-linux-x64.tar.xz' | head -1) && "
    "curl -fsSL https://nodejs.org/dist/latest-v22.x/$V | tar -xJ -C /usr/local --strip-components=1 && node --version && npm i -g --silent pnpm@9"
)
runner_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git", "curl", "xz-utils", "ca-certificates")
    .run_commands(NODE, "ln -sf $(command -v python3) /usr/local/bin/python || true")
    .uv_pip_install("pytest")
    .env({"HK_COMMIT": _commit(), "HK_PYTHON": "python3", "HK_REPO_CACHE": "/tmp/hk-repos", **CONFIG})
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
    ]  # fmt: skip
    print("starting:", " ".join(c if "API" not in c and c != os.environ["MODAL_LLM_API_KEY"] else "<key>" for c in cmd), flush=True)
    subprocess.Popen(cmd)


def _llm_env() -> dict:
    return {**os.environ, "MODAL_LLM_URL": serve.get_web_url()}


@app.function(image=runner_image, secrets=[llm_secret], timeout=60 * 60)
def ping_model() -> dict:
    """One chat request with a tool: is the server up, and does it return a structured tool call?"""
    import json
    import urllib.request

    url = serve.get_web_url().rstrip("/") + "/v1/chat/completions"
    body = {
        "model": MODEL,
        "max_tokens": 200,
        "messages": [{"role": "user", "content": "What is 2+3? Use the add tool."}],
        "tools": [{"type": "function", "function": {"name": "add", "description": "Add two numbers", "parameters": {"type": "object", "properties": {"a": {"type": "number"}, "b": {"type": "number"}}, "required": ["a", "b"]}}}],
    }
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Authorization": f"Bearer {os.environ['MODAL_LLM_API_KEY']}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=50 * 60) as r:  # the first call waits for the model to load
        d = json.loads(r.read())
    m = d["choices"][0]["message"]
    return {"model": d.get("model"), "finish_reason": d["choices"][0].get("finish_reason"), "tool_calls": m.get("tool_calls"), "content": (m.get("content") or "")[:200], "usage": d.get("usage")}


@app.function(image=runner_image, volumes={"/results": results}, secrets=[llm_secret], timeout=24 * 3600, cpu=4, memory=8192)
def run_experiment(experiment: str, limit: int = 0) -> dict:
    """Run one lift experiment to completion (or `limit` new trials). Resumable: results live on the Volume."""
    env = _llm_env()
    f = f"evals/experiments/{experiment}.json"
    log = f"/results/{experiment}.log"
    os.makedirs("/results", exist_ok=True)

    def cli(*args: str) -> int:
        with open(log, "a") as out:
            out.write(f"\n$ lift {' '.join(args)}  (commit {os.environ.get('HK_COMMIT', '?')[:12]}, model {MODEL})\n")
            out.flush()
            return subprocess.run(["node", "ts/src/evals/cli.ts", "lift", *args], cwd="/repo", env=env, stdout=out, stderr=subprocess.STDOUT).returncode

    codes = {"plan": cli("plan", f)}
    codes["run"] = cli("run", f, "--results-root", "/results", *(["--limit", str(limit)] if limit else []))
    results.commit()
    # grade and analyze read the results root through the run above; rerun analyze so the log ends with the report
    summary_path = f"/results/{experiment}/results.json"
    summary = {}
    if os.path.exists(summary_path):
        import json

        r = json.load(open(summary_path))
        summary = {"status": r.get("status"), "recorded": r["analysis"].get("recorded_trials"), "expected": r["analysis"].get("expected_trials"), "conditions": {k: {c: {x: v.get(x) for x in ("trials", "passed", "resolve_rate", "errors", "mean_tokens", "mean_wall_s")} for c, v in cs.items()} for k, cs in r["analysis"]["conditions"].items()}}
    results.commit()
    tail = open(log).read()[-3000:] if os.path.exists(log) else ""
    return {"experiment": experiment, "exit": codes, "summary": summary, "log_tail": tail}

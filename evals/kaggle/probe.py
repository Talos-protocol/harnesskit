"""Probe what a Kaggle kernel offers for model access (pushed by `kaggle.py probe`).

Prints names of relevant environment variables (values only for non-secret
URL/list variables), whether the internet is reachable, whether the
kaggle_benchmarks library is present and how it calls models, and the HTTP
shape the model proxy answers to. Secret values are never printed.
"""

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

OUT = "/kaggle/working/probe.json"
report = {}
SECRETISH = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|AUTH", re.I)


def redact(s):
    for k, v in os.environ.items():
        if SECRETISH.search(k) and v and len(v) > 6:
            s = s.replace(v, f"<{k}>")
    return s


names = sorted(k for k in os.environ if re.search(r"MODEL|PROXY|LLM|BENCH|KAGGLE|OPENAI|ANTHROPIC|GEMINI|GOOGLE", k, re.I))
report["env"] = {k: ("<set>" if SECRETISH.search(k) else os.environ[k][:300]) for k in names}

try:
    urllib.request.urlopen("https://example.com", timeout=10).read(100)
    report["internet"] = True
except Exception as e:
    report["internet"] = f"no: {type(e).__name__}"

try:
    import kaggle_benchmarks as kb  # noqa: F401

    report["kaggle_benchmarks"] = getattr(kb, "__version__", "present")
except Exception as e:
    report["kaggle_benchmarks"] = f"import failed: {type(e).__name__}"
    if report["internet"] is True:
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "kaggle-benchmarks"], capture_output=True, text=True)
        report["pip_install"] = r.returncode
        try:
            import kaggle_benchmarks as kb  # noqa: F401,F811

            report["kaggle_benchmarks"] = getattr(kb, "__version__", "present after pip")
        except Exception as e2:
            report["kaggle_benchmarks_after_pip"] = f"{type(e2).__name__}: {e2}"[:300]

try:
    import kaggle_benchmarks as kb

    report["kb_attrs"] = [a for a in dir(kb) if not a.startswith("_")][:80]
    import inspect

    src = []
    for mod in list(sys.modules):
        if mod.startswith("kaggle_benchmarks") and any(w in mod for w in ("llm", "model", "proxy", "client", "config")):
            try:
                f = inspect.getsourcefile(sys.modules[mod])
                txt = open(f).read()
                hits = [l.strip() for l in txt.splitlines() if re.search(r"MODEL_PROXY|base_url|environ|/v1|chat\.completions|messages\.create|openapi|genai", l)]
                src.append({"module": mod, "lines": hits[:25]})
            except Exception:
                pass
    report["kb_source_hints"] = src[:12]
except Exception:
    pass

url = os.environ.get("MODEL_PROXY_URL")
key = os.environ.get("MODEL_PROXY_API_KEY")
models = [m for m in os.environ.get("LLMS_AVAILABLE", "").split(",") if m]
report["calls"] = []


def call(method, path, body=None, headers=None):
    h = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url.rstrip("/") + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, redact(r.read(800).decode(errors="replace"))
    except urllib.error.HTTPError as e:
        return e.code, redact(e.read(500).decode(errors="replace"))
    except Exception as e:
        return None, f"{type(e).__name__}: {e}"[:300]


if url and key:
    m = next((x for x in models if "claude" in x), models[0] if models else "anthropic/claude-sonnet-5-5")
    tries = [
        ("GET", "/models", None, {"Authorization": f"Bearer {key}"}),
        ("POST", "/chat/completions", {"model": m, "max_tokens": 16, "messages": [{"role": "user", "content": "Say OK."}]}, {"Authorization": f"Bearer {key}"}),
        ("POST", "/v1/chat/completions", {"model": m, "max_tokens": 16, "messages": [{"role": "user", "content": "Say OK."}]}, {"Authorization": f"Bearer {key}"}),
        ("POST", "/v1/messages", {"model": m, "max_tokens": 16, "messages": [{"role": "user", "content": "Say OK."}]}, {"x-api-key": key, "anthropic-version": "2023-06-01"}),
        (
            "POST",
            "/chat/completions",
            {
                "model": m,
                "max_tokens": 64,
                "messages": [{"role": "user", "content": "What is 2+3? Use the add tool."}],
                "tools": [{"type": "function", "function": {"name": "add", "description": "Add two numbers", "parameters": {"type": "object", "properties": {"a": {"type": "number"}, "b": {"type": "number"}}, "required": ["a", "b"]}}}],
            },
            {"Authorization": f"Bearer {key}"},
        ),
    ]
    for method, path, body, h in tries:
        st, text = call(method, path, body, h)
        report["calls"].append({"req": f"{method} {path}" + (" +tools" if body and "tools" in body else ""), "model": body.get("model") if body else None, "status": st, "body": text})

open(OUT, "w").write(json.dumps(report, indent=1))
print(json.dumps(report, indent=1))

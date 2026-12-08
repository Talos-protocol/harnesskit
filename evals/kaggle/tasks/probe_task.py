# %%
# What Kaggle's benchmark task runner gives a task: model proxy settings, attached data, internet, Node, time.
import glob
import json
import os
import re
import subprocess
import time
import urllib.request

import kaggle_benchmarks as kbench

SECRETISH = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|AUTH", re.I)


@kbench.task(name="hk-probe", description="HarnessKit: inspect the benchmark task runner environment")
def hk_probe(llm) -> None:
    rep = {}
    rep["env"] = {k: ("<set>" if SECRETISH.search(k) else os.environ[k][:200]) for k in sorted(os.environ) if re.search(r"MODEL|PROXY|LLM|KAGGLE|BENCH", k)}
    rep["inputs"] = sorted(glob.glob("/kaggle/input/*/*"))[:20]
    try:
        urllib.request.urlopen("https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt", timeout=15).read(100)
        rep["internet"] = True
    except Exception as e:
        rep["internet"] = f"no: {type(e).__name__}"
    rep["node"] = subprocess.run("node --version 2>&1; which python3; python3 -m pytest --version 2>&1 | head -1; nproc; df -h /kaggle/working | tail -1", shell=True, capture_output=True, text=True).stdout
    rep["llm"] = repr(llm)[:200]
    t = time.time()
    r = llm.prompt("Reply with just OK.")
    rep["prompt"] = {"reply": str(r)[:50], "seconds": round(time.time() - t, 1)}
    os.makedirs("/kaggle/working", exist_ok=True)
    json.dump(rep, open("/kaggle/working/probe.json", "w"), indent=1)
    print("HK_PROBE " + json.dumps(rep))
    kbench.assertions.assert_true(True)


hk_probe.run(kbench.llm)

#!/usr/bin/env python3
"""Run HarnessKit lift experiments on Kaggle, headless, with the Kaggle API (stdlib only).

  python3 evals/kaggle/kaggle.py snapshot              # git archive HEAD -> private dataset <user>/harnesskit-code
  python3 evals/kaggle/kaggle.py push EXP [EXP ...]    # push private kernel <user>/harnesskit-lift running those experiments
  python3 evals/kaggle/kaggle.py probe                 # push <user>/harnesskit-probe: what model access a kernel has
  python3 evals/kaggle/kaggle.py status [KERNEL]
  python3 evals/kaggle/kaggle.py output DIR [KERNEL]   # download a kernel's outputs

Credentials: KAGGLE_API_TOKEN, or ~/.kaggle/credential (a KGAT_ token). Never printed.
The kernel reads the Kaggle secret CLAUDE_CODE_OAUTH_TOKEN; attach it to the kernel
once in the Kaggle editor (Add-ons -> Secrets).
"""

import json
import os
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

API = "https://api.kaggle.com/v1/"
DATASET = "harnesskit-code"
KERNEL = "harnesskit-lift"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))


# python.org builds on macOS ship without a CA bundle; fall back to the system's.
_CA = os.environ.get("SSL_CERT_FILE") or ("/etc/ssl/cert.pem" if os.path.exists("/etc/ssl/cert.pem") else None)
urllib.request.install_opener(urllib.request.build_opener(urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=_CA))))


def token():
    t = os.environ.get("KAGGLE_API_TOKEN") or open(os.path.expanduser("~/.kaggle/credential")).read().strip()
    if not t.startswith("KGAT_"):
        sys.exit("expected a KGAT_ Kaggle API token")
    return t


def rpc(method, body, check=True):
    req = urllib.request.Request(API + method, data=json.dumps(body).encode(), method="POST", headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        if not check:
            return {"error": f"HTTP {e.code}"}
        sys.exit(f"{method}: HTTP {e.code}: {e.read()[:500].decode(errors='replace')}")


def user():
    return rpc("security.OAuthService/IntrospectToken", {"token": token()})["username"]


def upload(path):
    st = os.stat(path)
    r = rpc("blobs.BlobApiService/StartBlobUpload", {"type": "DATASET", "name": os.path.basename(path), "contentLength": st.st_size, "contentType": "application/octet-stream", "lastModifiedEpochSeconds": int(st.st_mtime)})
    with open(path, "rb") as f:
        put = urllib.request.Request(r["createUrl"], data=f.read(), method="PUT", headers={"Content-Type": "application/octet-stream"})
        urllib.request.urlopen(put, timeout=600).read()
    return r["token"]


def snapshot():
    u = user()
    sha = subprocess.check_output(["git", "-C", ROOT, "rev-parse", "HEAD"], text=True).strip()
    if subprocess.check_output(["git", "-C", ROOT, "status", "--porcelain", "--untracked-files=no"], text=True).strip():
        sys.exit("working tree has uncommitted changes; commit first so the snapshot is one commit")
    d = tempfile.mkdtemp(prefix="hk-kaggle-")
    tar = os.path.join(d, "harnesskit.tar.gz")
    subprocess.check_call(["git", "-C", ROOT, "archive", "--format=tar.gz", "-o", tar, "HEAD"])
    with open(os.path.join(d, "COMMIT"), "w") as f:
        f.write(sha + "\n")
    files = [{"token": upload(os.path.join(d, n))} for n in ("harnesskit.tar.gz", "COMMIT")]
    # Private datasets are not listed by search: try a new version first, create on failure.
    r = rpc("datasets.DatasetApiService/CreateDatasetVersion", {"ownerSlug": u, "datasetSlug": DATASET, "body": {"versionNotes": sha, "files": files, "deleteOldVersions": True}}, check=False)
    if r.get("error"):
        r = rpc("datasets.DatasetApiService/CreateDataset", {"ownerSlug": u, "slug": DATASET, "title": "HarnessKit code snapshot", "licenseName": "unknown", "isPrivate": True, "files": files})
    if r.get("error"):
        sys.exit(f"dataset: {r['error']}")
    n = len(rpc("datasets.DatasetApiService/ListDatasetFiles", {"ownerSlug": u, "datasetSlug": DATASET}, check=False).get("datasetFiles", []))
    print(f"dataset {u}/{DATASET} @ {sha[:12]} ({n}+ files listed)")


def push(experiments):
    for e in experiments:
        if not os.path.exists(os.path.join(ROOT, "evals", "experiments", f"{e}.json")):
            sys.exit(f"no pre-registration evals/experiments/{e}.json")
    text = open(os.path.join(HERE, "kernel.py")).read().replace("__EXPERIMENTS__", json.dumps(experiments))
    save(KERNEL, text, [DATASET])


def save(kernel, text, datasets):
    u = user()
    r = rpc(
        "kernels.KernelsApiService/SaveKernel",
        {
            "slug": f"{u}/{kernel}",
            "newTitle": kernel,
            "text": text,
            "language": "python",
            "kernelType": "script",
            "isPrivate": True,
            "enableGpu": False,
            "enableTpu": False,
            "enableInternet": True,
            "datasetDataSources": [f"{u}/{d}" for d in datasets],
            "competitionDataSources": [],
            "kernelDataSources": [],
            "modelDataSources": [],
            "categoryIds": [],
        },
    )
    if r.get("error"):
        sys.exit(f"push: {r['error']}")
    print(f"pushed {r.get('ref')} version {r.get('versionNumber')} {r.get('url')}")


def status(kernel=KERNEL):
    u = user()
    r = rpc("kernels.KernelsApiService/GetKernelSessionStatus", {"userName": u, "kernelSlug": kernel})
    print(r.get("status"), r.get("failureMessage") or "")


def output(dest, kernel=KERNEL):
    u = user()
    os.makedirs(dest, exist_ok=True)
    r = rpc("kernels.KernelsApiService/ListKernelSessionOutput", {"userName": u, "kernelSlug": kernel})
    for f in r.get("files", []):
        p = os.path.join(dest, f["fileName"])
        os.makedirs(os.path.dirname(p), exist_ok=True)
        urllib.request.urlretrieve(f["url"], p)
        print(p)
    if r.get("log"):
        with open(os.path.join(dest, "kernel.log"), "w") as fh:
            fh.write(r["log"])
        print(os.path.join(dest, "kernel.log"))


if __name__ == "__main__":
    cmd, args = (sys.argv[1], sys.argv[2:]) if len(sys.argv) > 1 else ("", [])
    if cmd == "snapshot":
        snapshot()
    elif cmd == "push" and args:
        push(args)
    elif cmd == "probe":
        save("harnesskit-probe", open(os.path.join(HERE, "probe.py")).read(), [])
    elif cmd == "status":
        status(*args[:1])
    elif cmd == "output" and args:
        output(*args[:2])
    else:
        sys.exit(__doc__)

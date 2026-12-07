"""Collect the official harness's per-run reports (evaluation_results/gold.<run_id>.json)
into one summary. Verdicts are the official harness's `resolved` sets, unmodified."""
import argparse
import json
import os
import platform
import subprocess


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--swtbench", required=True)
    ap.add_argument("--tag", required=True)
    ap.add_argument("--instances", required=True)
    ap.add_argument("--model", default="gold")
    a = ap.parse_args()
    ids = [l.strip() for l in open(a.instances) if l.strip()]
    rows = []
    for iid in ids:
        p = os.path.join(a.swtbench, "evaluation_results", f"{a.model}.{a.tag}-{iid}.json")
        if not os.path.exists(p):
            rows.append({"instance_id": iid, "status": "missing_report"})
            continue
        r = json.load(open(p))
        if iid in r.get("resolved_ids", []):
            status = "resolved"
        elif iid in r.get("error_ids", []):
            status = "error"
        else:
            status = "unresolved"
        per = os.path.join(a.swtbench, "run_instance_swt_logs", f"{a.tag}-{iid}", a.model, iid, "report.json")
        detail = json.load(open(per)).get(iid, {}) if os.path.exists(per) else {}
        rows.append({
            "instance_id": iid,
            "status": status,
            "coverage_pred": detail.get("coverage_pred"),
            "report": os.path.relpath(p, a.swtbench),
        })
    ref = subprocess.run(["git", "-C", a.swtbench, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    docker = subprocess.run(["docker", "version", "--format", "{{.Server.Version}}"], capture_output=True, text=True).stdout.strip()
    resolved = sum(1 for r in rows if r["status"] == "resolved")
    print(json.dumps({
        "benchmark": "swt-bench-lite",
        "kind": "oracle-sanity",
        "is_sanity": True,
        "prediction": f"{a.model} test patch (official --predictions_path gold)",
        "grader": "official SWT-bench harness (python -m src.main): fail-before/pass-after against the gold code patch, in Docker",
        "swtbench_commit": ref,
        "docker": docker,
        "host": {"platform": platform.platform(), "machine": platform.machine(), "cpus": os.cpu_count()},
        "tag": a.tag,
        "n": len(rows),
        "resolved": resolved,
        "resolve_rate": round(resolved / len(rows), 4) if rows else None,
        "instances": rows,
    }, indent=2))


if __name__ == "__main__":
    main()

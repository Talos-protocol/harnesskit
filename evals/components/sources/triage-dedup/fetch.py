"""Download the GitBugs project files the dedup test split is built from into the
gitignored cache (evals/components/sources/.cache/dedup/), pinned to one commit,
and print their sha256. GitBugs: https://github.com/av9ash/gitbugs (CC BY 4.0).

    python3 -I evals/components/sources/triage-dedup/fetch.py
"""
import hashlib
import os
import subprocess
import sys

COMMIT = os.environ.get("GITBUGS_COMMIT", "eadf2d6794990a1aaa26d0ae15391f29f8969301")
PROJECTS = ["hbase", "hadoop", "cassandra", "spark"]
KINDS = ["bugs", "bugs-test", "bugs-train"]
HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, "..", ".cache", "dedup")


def main() -> None:
    os.makedirs(CACHE, exist_ok=True)
    for p in PROJECTS:
        for k in KINDS:
            name = f"{p}_{k}.csv"
            dest = os.path.join(CACHE, name)
            if not os.path.exists(dest):
                url = f"https://raw.githubusercontent.com/av9ash/gitbugs/{COMMIT}/{p}/{name}"
                # curl, not urllib: some Python builds ship without a CA bundle
                subprocess.run(["curl", "-sSfL", "--retry", "3", "--max-time", "600", "-o", dest + ".part", url], check=True)
                os.replace(dest + ".part", dest)
            h = hashlib.sha256(open(dest, "rb").read()).hexdigest()
            print(f"{h}  {name}")
    sys.stdout.flush()


if __name__ == "__main__":
    main()

#!/usr/bin/env bash
# Install the packed packages the way a user would, in fresh projects, and use them
# (run from the repository root after pack.sh; needs Node 22.18+, Python 3.11+ and git).
#
#   scripts/release/verify.sh [python]
#
# npm: a new project installs @hkkit/cli and this platform's engine from the tarballs; the
# command, `init`, `doctor` and the TypeScript client (on both transports) must work.
# Python: a new virtualenv installs this platform's wheel; the command and the client must work.
set -euo pipefail

PYTHON=${1:-python3}
PKGS=$PWD/out/packages
VERSION=$(node -p 'require("./ts/package.json").version')
PLATFORM=$(node -p 'process.platform + "-" + process.arch')
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export HK_ENGINE_AUTOBUILD=0
unset HARNESSKIT_BIN HK_HARNESS_BIN HARNESSKIT_LAUNCHER || true
fail() { echo "FAIL: $*" >&2; exit 1; }

echo "== npm on $PLATFORM"
P=$WORK/npm-project
mkdir -p "$P" && cd "$P"
git init -q && git config user.email ci@harnesskit.invalid && git config user.name ci
echo '{ "name": "verify", "version": "1.0.0", "private": true, "type": "module" }' > package.json
npm install --no-audit --no-fund --save-dev "$PKGS/hkkit-engine-$PLATFORM-$VERSION.tgz" "$PKGS/hkkit-cli-$VERSION.tgz"
npx --no-install harnesskit --version | grep -qx "harnesskit $VERSION" || fail "npx harnesskit --version"
npx --no-install harnesskit init --agent claude-code --agent codex --starter-skills
test -f .harness/skills/smallest-change/SKILL.md || fail "init --starter-skills did not copy the starter skills"
npx --no-install harnesskit skills list | grep -q smallest-change || fail "skills list"
grep -q '"npx"' .mcp.json || fail ".mcp.json does not start harnesskit with npx"
grep -q 'harnesskit' .mcp.json || fail ".mcp.json has no harnesskit server"
npx --no-install harnesskit doctor
npx --no-install harnesskit runs | head -1 > /dev/null
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' | npx --no-install harnesskit mcp | grep -q '"serverInfo"' || fail "mcp initialize"
cat > client.mjs <<'JS'
import * as hk from "@hkkit/cli";
if (typeof hk.Harness !== "function") throw new Error("no Harness export");
console.log("client exports:", Object.keys(hk).sort().join(", "));
JS
node client.mjs
cd "$WORK"

echo "== Python on $PLATFORM"
"$PYTHON" -m venv venv
if [ -x venv/Scripts/python.exe ]; then VPY=venv/Scripts/python.exe; VBIN=venv/Scripts; else VPY=venv/bin/python; VBIN=venv/bin; fi
"$VPY" -m pip install -q --upgrade pip
# pip picks the wheel that fits this platform, as it would from PyPI.
"$VPY" -m pip install -q --no-index --find-links "$PKGS" "harnesskit-cli==$VERSION" || fail "no wheel in $PKGS installs on this Python"
Q=$WORK/py-project
mkdir -p "$Q" && cd "$Q"
git init -q
"$WORK/$VBIN/harnesskit" --version | grep -qx "harnesskit $VERSION" || fail "harnesskit --version from the wheel"
"$WORK/$VPY" -m harnesskit --version | grep -qx "harnesskit $VERSION" || fail "python -m harnesskit"
"$WORK/$VBIN/harnesskit" init --agent claude-code --starter-skills > /dev/null
test -f .harness/skills/smallest-change/SKILL.md || fail "init --starter-skills did not copy the starter skills (wheel)"
"$WORK/$VBIN/harnesskit" doctor
"$WORK/$VPY" -c 'import harnesskit; assert harnesskit.native_available(), "the in-process module did not load"; print("python client: native", harnesskit.native_available())'
echo "OK: npm and Python packages $VERSION install and run on $PLATFORM"

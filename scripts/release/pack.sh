#!/usr/bin/env bash
# Pack the npm packages laid out by build-platform.sh, and the main @harnesskit/cli package that
# depends on them (run from the repository root, with Node and pnpm or npm).
#
#   scripts/release/pack.sh            # every out/npm/engine-* folder → out/packages/*.tgz
#
# The main package lists every platform package of this version as an optional dependency, so
# npm installs only the one for the user's platform. Wheels are copied next to the tarballs.
set -euo pipefail

ALL="darwin-arm64 darwin-x64 linux-x64 linux-arm64 win32-x64"
VERSION=$(node -p 'require("./ts/package.json").version')
PKGS=$PWD/out/packages
rm -rf "$PKGS" && mkdir -p "$PKGS"

for d in out/npm/engine-*/; do
  # Artifacts lose the executable bit; npm keeps the mode it packs.
  chmod +x "$d"bin/harnesskit "$d"bin/hk-engine 2>/dev/null || true
  (cd "$d" && npm pack --silent --pack-destination "$PKGS" > /dev/null)
done

# The main package, from a copy so the checkout's package.json is left alone.
(cd ts && rm -rf dist && node node_modules/typescript/bin/tsc -p tsconfig.build.json)
STAGE=$(mktemp -d)
cp -R ts/bin ts/dist ts/package.json ts/README.md ts/LICENSE "$STAGE/"
node -e '
const fs = require("fs"), f = process.argv[1], v = process.argv[2];
const p = JSON.parse(fs.readFileSync(f));
p.optionalDependencies = Object.fromEntries(process.argv[3].split(" ").map((x) => ["@harnesskit/engine-" + x, v]));
delete p.devDependencies; delete p.scripts;
fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
' "$STAGE/package.json" "$VERSION" "$ALL"
(cd "$STAGE" && npm pack --silent --pack-destination "$PKGS" > /dev/null)
rm -rf "$STAGE"

cp out/wheels/*.whl "$PKGS/" 2>/dev/null || true
ls -l "$PKGS"

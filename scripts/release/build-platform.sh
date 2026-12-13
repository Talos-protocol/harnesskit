#!/usr/bin/env bash
# Build HarnessKit for one platform and lay out its packages (run from the repository root).
#
#   scripts/release/build-platform.sh <rust-target> <platform> <wheel-platform-tag> [python]
#   scripts/release/build-platform.sh aarch64-apple-darwin darwin-arm64 macosx_11_0_arm64
#
# <platform> is Node's `${process.platform}-${process.arch}` (darwin-arm64, linux-x64, win32-x64…).
# Writes, under out/:
#   npm/engine-<platform>/   the @hkkit/engine-<platform> package, not packed: the
#                            harnesskit binary, hk-engine, the in-process Node module and the
#                            starter skills
#   wheels/                  the harnesskit-cli wheel for this platform (binary, in-process module
#                            and starter skills)
# The binary finds the starter skills (`init --starter-skills`) in a skills/ folder next to its bin/.
# Used by .github/workflows/engine-release.yml on every platform, and by hand to check a release.
set -euo pipefail

TARGET=$1
PLATFORM=$2
WHEEL_TAG=$3
PYTHON=${4:-python3}
OS=${PLATFORM%-*}
ARCH=${PLATFORM#*-}
EXT=""
[ "$OS" = win32 ] && EXT=".exe"

VERSION=$(grep -m1 '^version' rust/crates/hk-harness/Cargo.toml | cut -d'"' -f2)
REL=rust/target/$TARGET/release
OUT=out

echo "== build $PLATFORM ($TARGET), version $VERSION"
(cd rust && PYO3_PYTHON="$PYTHON" cargo build --locked --release -p hk-engine -p hk-harness -p hk-node -p hk-py --target "$TARGET")

echo "== smoke test"
"$REL/harnesskit$EXT" --version | grep -qx "harnesskit $VERSION"
"$REL/harnesskit$EXT" harnesses > /dev/null
echo '{"jsonrpc":"2.0","id":1,"method":"initialize"}' | "$REL/harnesskit$EXT" serve | grep -q '"hk-harness/1"'
"$REL/hk-engine$EXT" --version > /dev/null

case "$OS" in
  darwin) NODE_LIB=libhk_node.dylib PY_LIB=libhk_harness_native.dylib PY_OUT=hk_harness_native.abi3.so ;;
  win32) NODE_LIB=hk_node.dll PY_LIB=hk_harness_native.dll PY_OUT=hk_harness_native.pyd ;;
  *) NODE_LIB=libhk_node.so PY_LIB=libhk_harness_native.so PY_OUT=hk_harness_native.abi3.so ;;
esac

echo "== npm package @hkkit/engine-$PLATFORM"
DIR=$OUT/npm/engine-$PLATFORM
rm -rf "$DIR" && mkdir -p "$DIR/bin"
cp "$REL/harnesskit$EXT" "$REL/hk-engine$EXT" "$DIR/bin/"
cp "$REL/$NODE_LIB" "$DIR/bin/harnesskit.node"
cp -R skills "$DIR/skills"
cp LICENSE "$DIR/"
cat > "$DIR/package.json" <<JSON
{
  "name": "@hkkit/engine-$PLATFORM",
  "version": "$VERSION",
  "description": "HarnessKit for $PLATFORM: the harnesskit binary, its in-process Node module, hk-engine and the starter skills. Installed by @hkkit/cli.",
  "license": "Apache-2.0",
  "repository": { "type": "git", "url": "git+https://github.com/Talos-protocol/harnesskit.git" },
  "os": ["$OS"],
  "cpu": ["$ARCH"],
  "files": ["bin", "skills", "LICENSE"],
  "publishConfig": { "access": "public" }
}
JSON
cat > "$DIR/README.md" <<MD
# @hkkit/engine-$PLATFORM

The HarnessKit engine for $PLATFORM. Install [\`@hkkit/cli\`](https://www.npmjs.com/package/@hkkit/cli) instead; it depends on this package for your platform.
MD

echo "== wheel harnesskit-cli ($WHEEL_TAG)"
rm -rf python/src/harnesskit/bin python/src/harnesskit/skills python/dist
mkdir -p python/src/harnesskit/bin "$OUT/wheels"
cp "$REL/harnesskit$EXT" python/src/harnesskit/bin/
cp -R skills python/src/harnesskit/skills
rm -f python/src/harnesskit/hk_harness_native*
cp "$REL/$PY_LIB" "python/src/harnesskit/$PY_OUT"
"$PYTHON" -m pip install -q build wheel
(cd python && "$PYTHON" -m build --wheel --outdir dist)
"$PYTHON" -m wheel tags --remove --python-tag cp311 --abi-tag abi3 --platform-tag "$WHEEL_TAG" python/dist/*.whl
mv python/dist/*.whl "$OUT/wheels/"
rm -rf python/src/harnesskit/bin python/src/harnesskit/skills python/dist
ls -l "$DIR/bin" "$OUT/wheels"

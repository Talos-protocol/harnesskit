.PHONY: test test-rs test-ts test-py build native package lint verify-site

test: test-rs test-ts test-py

# The engine: kernel, harnesses, skills, hooks, shared memory, installers, team, the harnesskit command.
test-rs:
	cd rust && cargo test -q --workspace

lint:
	cd rust && cargo fmt --check && cargo clippy -q --workspace --all-targets -- -D warnings

# The TypeScript client and the eval tooling (they use the binary built here).
test-ts: build native
	cd ts && pnpm -s typecheck && HK_ENGINE_AUTOBUILD=0 pnpm -s test

# The Python client.
test-py: build native
	cd python && HK_ENGINE_AUTOBUILD=0 uv run -q pytest -q

# The harnesskit binary and hk-engine.
build:
	cd rust && cargo build -q --release -p hk-harness -p hk-engine

# The engine in process for Python (PyO3) and Node (N-API).
native:
	python3 python/scripts/build_native.py
	node ts/scripts/build-native.ts

# The npm package (command + TypeScript client) and a Python wheel for this machine.
package: build native
	cd ts && pnpm -s build && npm pack --silent
	mkdir -p python/src/harnesskit/bin && cp rust/target/release/harnesskit python/src/harnesskit/bin/
	cd python && uv build --wheel -q

verify-site:
	cd site && pnpm -s lint && pnpm -s build

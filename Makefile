.PHONY: test test-ts test-py test-rs test-cli conformance golden registry evals verify-site engine

test: test-ts test-py test-rs test-cli

test-ts:
	cd ts && pnpm -s typecheck && pnpm -s test

test-py:
	cd python && uv run -q pytest -q

test-rs:
	cd rust && cargo test -q --workspace

# The engine binary the TypeScript and Python clients use (they also build it on demand).
engine:
	cd rust && cargo build -q --release -p hk-engine

test-cli:
	cd cli && pnpm -s typecheck && pnpm -s test
	node cli/scripts/build-registry.ts --check

conformance:
	cargo build -q --manifest-path rust/Cargo.toml
	cd python && uv sync -q
	python3 conformance/run.py

golden:
	cd ts && node src/conformance/cli.ts golden

registry:
	node cli/scripts/build-registry.ts

evals:
	node ts/src/evals/cli.ts components
	node ts/src/evals/cli.ts export

verify-site:
	cd site && pnpm -s verify

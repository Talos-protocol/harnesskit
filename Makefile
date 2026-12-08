.PHONY: test test-ts test-py test-rs test-cli conformance golden registry evals verify-site

test: test-ts test-py test-rs test-cli

test-ts:
	cd ts && pnpm -s typecheck && pnpm -s test

test-py:
	cd python && uv run -q pytest -q

test-rs:
	cd rust && cargo test -q --workspace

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

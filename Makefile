.PHONY: test test-ts test-py test-rs conformance golden

test: test-ts test-py test-rs

test-ts:
	cd ts && pnpm -s typecheck && pnpm -s test

test-py:
	cd python && uv run -q pytest -q

test-rs:
	cd rust && cargo test -q

conformance:
	cargo build -q --manifest-path rust/Cargo.toml
	cd python && uv sync -q
	python3 conformance/run.py

golden:
	cd ts && node src/conformance/cli.ts golden

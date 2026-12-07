# Spec rules

Read in step 3.

## What counts as a test path (the `only-test-files` guard)

A path is a test path when it matches any of:

- a directory segment `test/`, `tests/`, `__tests__/` or `spec/`;
- a file ending `.test.<ext>` or `.spec.<ext>` for `js`, `ts`, `jsx`, `tsx`, `mjs`, `cjs`, `mts`, `cts`;
- a Python file `test_*.py` or `*_test.py`; Go or Rust `*_test.go`, `*_test.rs`.

Fixtures belong under a test directory (`test/fixtures/`). Shell commands that
write elsewhere (`>`, `tee`, `sed -i`) are denied too.

## Good spec tests (after Matt Pocock's `tdd`)

| Rule | Bad | Good |
|---|---|---|
| Test the seam, not internals | Assert on a private helper or a mocked collaborator | Call the exported function or the CLI and assert its output |
| Independent expected values | `expect(total(x)).toBe(x.net * 1.0825)` | `expect(total({ net: 10 })).toBe(10.83)` |
| One behaviour per test | A test checking parsing, formatting and I/O | Three tests, each named for its behaviour |
| Name says the behaviour | `test1` | `slugify folds accents to ASCII` |
| Deterministic | Uses `Date.now()`, random ports, network | Fixed clock, seeded random, local fixture |

Bug-first commits: for a bugfix the harness commits your spec as
`test: reproduce <summary>` before `fix: ...`, so reviewers see red then green.

# Repro patterns

Pick the first seam that reaches the reported code path:

- A unit test at the function the stack trace names.
- An integration test through the public API.
- A CLI invocation with a fixture input, diffed against a known-good output.

For intermittent failures, follow [flaky.md](flaky.md).

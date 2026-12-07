<!-- harnesskit:begin v1 -->
## HarnessKit

This repository runs HarnessKit harnesses through the `harnesskit` MCP server and the `harnesskit-*` skills. Use `hk_open(harness: "coding")` for coding tasks (bug fixes, features, refactors), and follow the matching skill.
Finish each phase with `hk_submit`; the server runs the gates. After a context compaction, call `hk_status` with the run id in `.harness/active.json`.
A run is done only when its state is `succeeded`. Never edit protected tests or harness and host config to get there.
<!-- harnesskit:end -->

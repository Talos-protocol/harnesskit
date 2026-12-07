---
name: itest-draft
description: Draft a note for the integration test harness. Use in the draft phase.
metadata:
  harnesskit:
    harness: itest
    phase: draft
    gates: [length]
    tools: [note_write]
    version: 0.1.0
---

# Draft

1. Find the note tool with tool_search, then write the note. Done when note_write succeeded.
2. Submit with submit_note.

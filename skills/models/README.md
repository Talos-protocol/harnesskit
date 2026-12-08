# Model notes (prompt packs)

One short file per model family. The embedded driver appends the file for the
run's model to a phase's instructions when the harness turns `modelNotes` on.
Gates, guards and tools are model-neutral and live in code; only wording that
helps one family and can hurt another belongs here (see
docs/design/17-adaptive-harness.md). Keep each file under 20 lines. A note
earns its place by a measured change on a development split, never on the
reporting split.

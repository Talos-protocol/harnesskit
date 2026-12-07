---
name: writing-for-agents
description: >-
  Write documents an agent consumes. Use when creating or editing a skill, a
  reference file, or an AGENTS.md instruction block.
metadata:
  harnesskit:
    harness: shared
    phase: "*"
    version: 0.1.0
---

# Writing for agents

A reference for every document an agent reads. Frontmatter and invocation details are in
`references/mechanics.md`.

## Steps and completion criteria

Every numbered step ends on a `Done when:` line that names an observable state: a command's exit
code, a file that exists, a field that holds a value.

## Leading words

Use one compact, pretrained word for a whole behaviour (_red_, _tight_) and repeat the word, not
the explanation.

## Positive phrasing

State the target behaviour. Pair a hard guardrail with the behaviour to do instead.

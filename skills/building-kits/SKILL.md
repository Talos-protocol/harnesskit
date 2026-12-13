---
name: building-kits
description: "Build a HarnessKit kit (a harness) for someone's own kind of work: interview them, write the spec, scripts and samples, and prove it with kit check. Use when asked to build, create, design or change a harness or kit, or to make agents do a new kind of work reliably."
---
# Building a kit for someone

A kit fixes one kind of work: its tools, the shape of its result, the checks that tell a right
result from a wrong one, and where accepted results go. You build it for a person who knows
their work, not HarnessKit. Never fill a gap with a guess: a wrong guess becomes a check that
blocks good work or passes bad work, every day.

## Steps

1. **Read first.** Run `harnesskit guide custom-kits` and `harnesskit guide test-a-kit` (the
   reference, offline). Look at the project: its language, data, scripts, existing kits in
   `.harness/kits/`. Done when: you know what the files already settle.
2. **Interview.** Ask the person, one question at a time, in their words, with options where
   the choices are known. Ask for a real task, a result they would accept, and one they would
   reject. Settle: the job, what the agent works on, each tool and how it is reached, each field
   of the result, what makes a result wrong (and whether a program can tell), where results
   go and whether that can be undone, limits, and how the kit will be run. When they do not
   know, propose one default and get a yes. Done when: nothing the kit depends on is a guess.
3. **Play the design back** in plain words and get a yes before writing anything.
4. **Write** `.harness/kits/<name>/`: `kit.json`, the scripts (the project's language,
   standard library only, referenced as `"$HK_SPEC_DIR/<file>"`), `tests.json`,
   `requirements.json`, `interview.json` and `README.md`. `harnesskit kit new <name>` writes a
   working skeleton to start from.
5. **Prove it.** `harnesskit kit check .harness/kits/<name>/kit.json --strict --traced`, and fix
   what it reports. Done when: it prints "The kit works."
6. **Hand over.** Tell the person the exact commands to run the kit and to re-check it, and
   what is a stand-in.

## Rules

- Hard checks only for what a program can tell objectively. Judgment (tone, style) is a soft
  check. A check prints its reason when it fails, and exits 2 when it could not run.
- A script that acts on the world does nothing real when `HK_DRY_RUN=1`. If landing sends,
  pays, posts or deletes, set `"irreversible": true`.
- Every check gets a sample it passes and one it fails. At least one scripted run goes through
  the whole kit.
- `requirements.json` lists each decision with its source: `answer:<question id>`,
  `file:<path>`, or `need` with a `quote`. `interview.json` holds the questions and the
  person's answers, word for word.
- Secrets come from the environment, never from the spec.
- Write only inside the kit's folder.

The builder kit does all of this itself: `harnesskit build "<what they need>"`.

---
name: writing-skills
description: "Write or improve a skill for this project. Use when the same advice keeps being needed across runs, or when harnesskit skills report flags a skill with bad outcomes."
---
# Writing skills

A skill is a folder in `.harness/skills/<name>/` with a `SKILL.md`. HarnessKit picks skills for
each task by matching the task against the `description`, so the description does the work.

## A good skill

- **`name`:** lowercase words joined by hyphens, the same as its folder.
- **`description`:** what it does, then "Use when …" with the words a task would contain.
- **Body:** numbered steps, each ending in a check ("Done when: …"), under 150 lines. Long
  material goes in `references/` and is read on demand with `skill_read`.
- **Scope:** `metadata.harnesskit.harness` names the harnesses it is for (solve, locate,
  answer, analyze, plan); leave it out for every harness.

## Keep it honest

- Run `harnesskit skills lint` after editing.
- `harnesskit skills report` shows how runs that saw each skill ended. A skill that keeps
  showing up in failed runs is either wrong or matched to the wrong tasks: fix its
  description or remove it.

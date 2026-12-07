# Conflict classes

Read in step 4.

| Class | Typical files | Objective pattern |
|---|---|---|
| Build-on | Route tables, barrel `index.ts`, registries, a dependency's interface that changed | "The integration branch already has X (from <task>) in <file>. Add Y beside it; keep X as is." |
| Out of area | Lockfiles, `package.json`, CI config, another task's module | "Do not modify <file>; <task> owns it. If you need <thing>, use <existing interface>." |
| Superseded | Files the other task deleted or rewrote to do the same thing | Drop: "superseded by <task>, which <did what>." |
| Formatting-only | Whole-file reformat by a formatter | "Format only the lines you change; do not run the formatter on whole files." |

Lockfiles and generated files: never merge them by hand. The task that owns the
dependency change regenerates them; others leave them untouched.

Why not edit the integration worktree: the merge gate runs the task's acceptance
and the global acceptance after merging. A hand-made merge commit there has had
neither, and later merges build on it.

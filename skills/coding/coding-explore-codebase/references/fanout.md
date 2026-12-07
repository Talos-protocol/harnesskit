# Fan-out brief for exploration sub-agents

Read in step 6. After poteto's `how` (explorers with distinct angles, then a
synthesis) and `guard-the-context-window` (large reads stay in the sub-agent).

```text
You are exploring <repo> read-only for this task: <task, one line>.
Your angle: <entry points | data model | tests and history>. Stay in it.
Domain words: <3-5 glossary terms with their meaning here>.
Return at most 10 lines, each "<claim> — <path>:<line>". No line without a pointer.
Do not edit files. Do not summarise files you did not open.
```

| Angle | Questions |
|---|---|
| Entry points | Where does the user-facing action enter (CLI, route, job, event)? Which handler reaches the task's behaviour? |
| Data model | Which types, tables or schemas carry the data? Where are they created and changed? |
| Tests and history | Which tests cover the area and how are they run? Which recent commits touched it (`git log --oneline -n 20 -- <dir>`)? |

Merge the summaries: keep claims that two angles agree on, open the file for any
single-source claim the map depends on.

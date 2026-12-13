# 10 · Your own kit

When none of the built-in kits fits your kind of work (support replies, data jobs, media pipelines, games), describe your own in a JSON **spec**. A spec says:
- what the model works on (the environment);
- which tools it gets;
- what its result must look like;
- how the result is checked;
- where it goes when accepted.

Tools, checks and the landing step are **commands**, so you write them in any language.

## A complete example: refund replies

[`examples/refund-kit/`](examples/refund-kit) is a working kit for answering refund requests. It has:
- a lookup tool;
- a hard policy check that **proves** a reply is within policy;
- a soft tone check;
- a landing step that "sends" the reply, marked **irreversible** so it's only ever sent once.

Try it with no model and no cost. It uses a scripted model whose first reply breaks the policy:

```bash
cd docs/guide/examples/refund-kit
npx harnesskit --project . run --harness refund.json --model scripted:scripted-model.json \
  --task "Customer on order A-1001: the blender arrived broken, I want my money back."
cat outbox.jsonl
```

The first reply refunds 59.90 on a 49.90 order. The `policy` check refuses it with its reason, the model corrects the amount, and the run ends `verified` with exactly one message in `outbox.jsonl`. Swap `--model` for a real model (or `--agent claude-code`) to use it for real.

The spec, `refund.json`:

```json
{
  "name": "refund-reply",
  "instructions": "You answer refund requests. Look the order up, decide within the policy (refunds only within 30 days of delivery, never more than the order total), and write the reply to the customer.",
  "environment": { "kind": "workspace", "read_only": true, "shell": false, "code_index": false },
  "tools": [
    { "name": "order_lookup", "description": "An order by id: total, status and days since delivery.", "read_only": true,
      "input_schema": { "type": "object", "properties": { "order_id": { "type": "string" } }, "required": ["order_id"] },
      "command": "python3 \"$HK_SPEC_DIR/lookup.py\"" }
  ],
  "finish": { "name": "reply", "description": "Your decision and the message to the customer.",
    "schema": { "type": "object", "required": ["order_id", "decision", "amount", "message"], "properties": {
      "order_id": { "type": "string" },
      "decision": { "type": "string", "enum": ["refund", "deny"] },
      "amount":   { "type": "number", "minimum": 0 },
      "message":  { "type": "string", "minLength": 20 } } } },
  "checks": [
    { "id": "policy", "hard": true, "proof": true, "command": "python3 \"$HK_SPEC_DIR/policy.py\"" },
    { "id": "tone", "command": "python3 \"$HK_SPEC_DIR/tone.py\"" }
  ],
  "advisory": ["tone"],
  "land": { "command": "python3 \"$HK_SPEC_DIR/send.py\"" },
  "irreversible": true,
  "fingerprint": "python3 -c 'import json,sys; s=json.load(sys.stdin); print(s[\"decision\"], s[\"amount\"])'",
  "budgets": { "max_steps": 10 }
}
```

The check, `policy.py`. It reads the submission on stdin, exits 0 to pass, and exits 1 with the reason on stdout to fail:

```python
import json, sys
s = json.load(sys.stdin)
order = json.load(open("orders.json")).get(s["order_id"])
if order is None:
    print(f"There is no order {s['order_id']}.")
    sys.exit(1)
if s["decision"] == "refund" and order["days_since_delivery"] > 30:
    print("Refunds are only possible within 30 days of delivery.")
    sys.exit(1)
if s["amount"] > order["total"]:
    print(f"The refund ({s['amount']}) is more than the order total ({order['total']}).")
    sys.exit(1)
```

## How commands talk to the harness

All commands run in the workspace root, with `HK_ROOT` (the workspace) and `HK_SPEC_DIR` (the folder the spec is in) set. Refer to your scripts as `"$HK_SPEC_DIR/…"` so the kit works from anywhere.

| Command | Gets on stdin | Answers with |
|---|---|---|
| **tool** | its arguments as JSON (also in `HK_ARGS`) | stdout is the result. A non-zero exit makes it an error the model sees. |
| **check** | the submission as JSON | exit 0 passes. Any other exit fails, with stdout as the feedback, except exit 2, which means the check *couldn't run* (inconclusive, not a failure). |
| **land** | `{"submission": …, "support": "verified" \| "partial" \| …}` | JSON on stdout, recorded as `landed` |
| **fingerprint** | a submission as JSON | the submission in a canonical form, so two attempts can be compared |

Tools time out after `timeout_s` (default 120). The model's own commands run in the sandbox. Your spec's tools, checks and landing step are your code, and are **not** sandboxed.

## Every field

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | The kit's name, shown in records and `runs`. |
| `version` | no | Recorded with each run. |
| `extends` | no | Start from a built-in kit (`solve`, `locate`, `answer`, `analyze`, `bare`) and change it. Its tools, brief and checks are kept, and yours are added. |
| `instructions` | yes, unless `extends` | The system prompt. With `extends`, it's appended to the kit's own. |
| `environment` | no | What the model works on (below). Default: none. |
| `tools` | no | Command tools: `name`, `description`, `input_schema` (JSON Schema), `command`, `read_only`, `timeout_s`. |
| `finish` | no | The finish tool: `name`, `description`, `schema` (JSON Schema of the result). Without it, the run ends when the model answers in plain text. |
| `checks` | no | `id`, `command`, `hard` (default false: soft), `proof`, `kind` (a label for the failure, default `failed`), `timeout_s`. |
| `advisory` | no | Check ids (or `id:kind`) whose failures are recorded but never block or trigger a retry. |
| `land` | no | `{ "command": … }`: where an accepted result goes. |
| `irreversible` | no | Landing acts on the world (a message sent, a payment made). See below. |
| `fingerprint` | no | A command that prints a submission canonically. Default: the submission's answer or first file. |
| `memory` | no | `working_state` (default) or `none`. Shared memory still comes from `[memory]` in the config. |
| `budgets` | no | `max_steps`, `max_attempts`, `max_consults`, `max_tokens`, `max_wall_ms`. |
| `control` | no | `plan`, `review` (use the advisor), `soft_retries`, `stuck_errors`, `stuck_repeats`, `warn_steps_left`. |
| `context` | no | `keep_recent_turns`, `maintain_every`, `high_water`, `low_water`, `supersede`. These tune how the conversation is compacted. |

Unknown fields are errors, so a typo doesn't silently do nothing.

**`environment.kind`:**
- `workspace`: files in the workspace root. Options: `read_only`, `shell` (give it a sandboxed shell), `code_index` (code search tools), `sandbox` (`auto`/`os`/`none`).
- `corpus`: documents to search, set with `corpus` (a JSON file, as for [answer](04-kits.md#answer-questions-over-documents)).
- `data`: the CSV and SQLite files in the workspace, query-only, as for [analyze](04-kits.md#analyze-questions-about-csv-or-sqlite-data).
- `none`: only your tools.

## What the ladder does with these flags

On the model ladder (`--agent claude-code`), three spec fields change how the conductor works:

- **`"proof": true`** on a check: its pass *proves* the result right, not merely that nothing looks wrong. Examples: a refund within policy, a level cleared, loudness in range. A proven result is accepted without a review. Mark a check `proof` only when its pass really settles the question.
- **`"irreversible": true`**: every tier works in draft, so landing is held back. Nothing is run twice to check or audit it, and the ladder lands the accepted result **once**.
- **`"fingerprint"`**: lets the `agree` judge compare two independent attempts ("the same decision and amount"), so a second blind run can confirm a result without a reviewer.

## Using your kit

```bash
npx harnesskit run --harness path/to/kit.json --model …            # embedded
npx harnesskit run --harness path/to/kit.json --agent claude-code   # on the ladder
```

- To make it the project's default, set `[harness] default = "path/to/kit.json"`. Connected agents then get it through `hk_start`. Run `harnesskit sync` after changing it.
- To use it for one team task, set `"harness": "path/to/kit.json"` on the task in a [plan](06-teams.md#write-the-plan-yourself).

A relative spec path is looked up from the current folder, then from the project root. To keep a spec under version control, put it in the project (for example `.harness/kits/refund/refund.json`) and commit it.

## From code instead

If you'd rather write the tools, checks and landing in Python or TypeScript than as commands, start from a built-in kit or a spec, and register functions on it with `@h.tool`, `@h.check`, `@h.land`, `@h.provider` and `@h.hook`. You can pass a spec as a dict or object instead of a file. See [From code](11-from-code.md).

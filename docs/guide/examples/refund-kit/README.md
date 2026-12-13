# Example kit: refund replies

A custom HarnessKit kit, explained in [Your own kit](../../10-custom-kits.md).

| File | Role |
|---|---|
| `refund.json` | the spec: environment, tool, result schema, checks, landing |
| `lookup.py` | the `order_lookup` tool |
| `policy.py` | a hard check that proves a reply is within policy |
| `tone.py` | a soft, advisory check |
| `send.py` | the landing step (appends to `outbox.jsonl`); irreversible, so it runs once |
| `orders.json` | the data the tool and the check read |
| `scripted-model.json` | a scripted model for trying the kit at no cost |

```bash
npx harnesskit --project . run --harness refund.json --model scripted:scripted-model.json \
  --task "Customer on order A-1001: the blender arrived broken, I want my money back."
cat outbox.jsonl
```

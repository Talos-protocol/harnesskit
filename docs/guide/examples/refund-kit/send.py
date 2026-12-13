import json, sys
d = json.load(sys.stdin)
with open("outbox.jsonl", "a") as f:
    f.write(json.dumps(d["submission"]) + "\n")
print(json.dumps({"sent": True, "support": d["support"]}))

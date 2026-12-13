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
if s["decision"] == "deny" and s["amount"] != 0:
    print("A denied request refunds nothing: set amount to 0.")
    sys.exit(1)

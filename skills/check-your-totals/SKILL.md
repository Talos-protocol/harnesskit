---
name: check-your-totals
description: "Get aggregates over CSV or SQLite data right: filters, units, duplicates and joins. Use when a question asks for a total, count, average or share computed from tables."
metadata:
  harnesskit:
    harness: analyze
---
# Check your totals

Most wrong data answers are right SQL for the wrong rows.

## Steps

1. **Look before you query:** `data_tables`, then `data_profile` on the tables you need. Note
   status columns, units (cents vs. dollars), nulls and duplicate keys.
2. **Write the filter the question implies:** "paid orders" means a status filter; "last month"
   means a date range; "customers" may mean distinct customers.
3. **Compute it twice, two ways:** for example `SUM(amount)` with a `WHERE`, and a `GROUP BY
   status` that shows the same number in the right group. Different numbers mean a wrong
   filter or a join that duplicates rows.
4. **State the unit** in the answer (currency, percent, count).

Done when: two independent queries agree and the answer names its unit. Call `answer` with
the SQL that produced it.

---
name: body-length-warn
description: >-
  Run the body-length-warn demo check and submit its result. Use when a fixture needs the body-length-warn case.
metadata:
  harnesskit:
    harness: demo
    phase: run
    gates: [demo.passed]
    guards: [no-source-edits]
    tools: [shell.run, code.view]
    version: 0.1.0
---
# Demo

Run the demo check and submit its result to the harness.

## Steps

1. Run the check with `scripts/check.sh` and read its exit code.
   Done when: `scripts/check.sh` exits 0 and prints `OK`.
2. Submit the result with `hk_submit(run_id, payload, request_id)`.
   Done when: `hk_submit` returns `accepted: true`.

## Notes

- Input 1 lives in `input-1.txt`.
- Input 2 lives in `input-2.txt`.
- Input 3 lives in `input-3.txt`.
- Input 4 lives in `input-4.txt`.
- Input 5 lives in `input-5.txt`.
- Input 6 lives in `input-6.txt`.
- Input 7 lives in `input-7.txt`.
- Input 8 lives in `input-8.txt`.
- Input 9 lives in `input-9.txt`.
- Input 10 lives in `input-10.txt`.
- Input 11 lives in `input-11.txt`.
- Input 12 lives in `input-12.txt`.
- Input 13 lives in `input-13.txt`.
- Input 14 lives in `input-14.txt`.
- Input 15 lives in `input-15.txt`.
- Input 16 lives in `input-16.txt`.
- Input 17 lives in `input-17.txt`.
- Input 18 lives in `input-18.txt`.
- Input 19 lives in `input-19.txt`.
- Input 20 lives in `input-20.txt`.
- Input 21 lives in `input-21.txt`.
- Input 22 lives in `input-22.txt`.
- Input 23 lives in `input-23.txt`.
- Input 24 lives in `input-24.txt`.
- Input 25 lives in `input-25.txt`.
- Input 26 lives in `input-26.txt`.
- Input 27 lives in `input-27.txt`.
- Input 28 lives in `input-28.txt`.
- Input 29 lives in `input-29.txt`.
- Input 30 lives in `input-30.txt`.
- Input 31 lives in `input-31.txt`.
- Input 32 lives in `input-32.txt`.
- Input 33 lives in `input-33.txt`.
- Input 34 lives in `input-34.txt`.
- Input 35 lives in `input-35.txt`.
- Input 36 lives in `input-36.txt`.
- Input 37 lives in `input-37.txt`.
- Input 38 lives in `input-38.txt`.
- Input 39 lives in `input-39.txt`.
- Input 40 lives in `input-40.txt`.
- Input 41 lives in `input-41.txt`.
- Input 42 lives in `input-42.txt`.
- Input 43 lives in `input-43.txt`.
- Input 44 lives in `input-44.txt`.
- Input 45 lives in `input-45.txt`.
- Input 46 lives in `input-46.txt`.
- Input 47 lives in `input-47.txt`.
- Input 48 lives in `input-48.txt`.
- Input 49 lives in `input-49.txt`.
- Input 50 lives in `input-50.txt`.
- Input 51 lives in `input-51.txt`.
- Input 52 lives in `input-52.txt`.
- Input 53 lives in `input-53.txt`.
- Input 54 lives in `input-54.txt`.
- Input 55 lives in `input-55.txt`.
- Input 56 lives in `input-56.txt`.
- Input 57 lives in `input-57.txt`.
- Input 58 lives in `input-58.txt`.
- Input 59 lives in `input-59.txt`.
- Input 60 lives in `input-60.txt`.
- Input 61 lives in `input-61.txt`.
- Input 62 lives in `input-62.txt`.
- Input 63 lives in `input-63.txt`.
- Input 64 lives in `input-64.txt`.
- Input 65 lives in `input-65.txt`.
- Input 66 lives in `input-66.txt`.
- Input 67 lives in `input-67.txt`.
- Input 68 lives in `input-68.txt`.
- Input 69 lives in `input-69.txt`.
- Input 70 lives in `input-70.txt`.
- Input 71 lives in `input-71.txt`.
- Input 72 lives in `input-72.txt`.
- Input 73 lives in `input-73.txt`.
- Input 74 lives in `input-74.txt`.
- Input 75 lives in `input-75.txt`.
- Input 76 lives in `input-76.txt`.
- Input 77 lives in `input-77.txt`.
- Input 78 lives in `input-78.txt`.
- Input 79 lives in `input-79.txt`.
- Input 80 lives in `input-80.txt`.
- Input 81 lives in `input-81.txt`.
- Input 82 lives in `input-82.txt`.
- Input 83 lives in `input-83.txt`.
- Input 84 lives in `input-84.txt`.
- Input 85 lives in `input-85.txt`.
- Input 86 lives in `input-86.txt`.
- Input 87 lives in `input-87.txt`.
- Input 88 lives in `input-88.txt`.
- Input 89 lives in `input-89.txt`.
- Input 90 lives in `input-90.txt`.
- Input 91 lives in `input-91.txt`.
- Input 92 lives in `input-92.txt`.
- Input 93 lives in `input-93.txt`.
- Input 94 lives in `input-94.txt`.
- Input 95 lives in `input-95.txt`.
- Input 96 lives in `input-96.txt`.
- Input 97 lives in `input-97.txt`.
- Input 98 lives in `input-98.txt`.
- Input 99 lives in `input-99.txt`.
- Input 100 lives in `input-100.txt`.
- Input 101 lives in `input-101.txt`.
- Input 102 lives in `input-102.txt`.
- Input 103 lives in `input-103.txt`.
- Input 104 lives in `input-104.txt`.
- Input 105 lives in `input-105.txt`.

## Recovery

| Symptom | Recovery |
|---|---|
| `scripts/check.sh` exits 1 | Read the first failing input in `references/details.md` and correct it. |
| `hk_submit` returns a gate failure | Fix the field the gate message names, then resubmit. |

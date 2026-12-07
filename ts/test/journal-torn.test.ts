import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileJournalStore } from "../src/durable/journal.ts";
import type { Event } from "../src/core/types.ts";

const ev = (seq: number): Event => ({ v: "harnesskit/0.1", run_id: "r", seq, ts: "t", type: "run.started", data: { n: seq } }) as Event;

test("a torn final line is truncated on load, so the next append starts a clean line", () => {
  const path = join(mkdtempSync(join(tmpdir(), "hk-torn-")), "journal.jsonl");
  const store = new FileJournalStore(path);
  store.append(ev(0));
  store.append(ev(1));
  appendFileSync(path, '{"v":"harnesskit/0.1","run_id":"r","seq":2,"ty'); // process died mid-write
  const reopened = new FileJournalStore(path);
  assert.equal(reopened.load().length, 2);
  reopened.append(ev(2));
  reopened.append(ev(3));
  const again = new FileJournalStore(path).load();
  assert.deepEqual(again.map((e) => e.seq), [0, 1, 2, 3]);
  assert.ok(readFileSync(path, "utf8").endsWith("\n"));
});

test("a corrupt line before the end is still an error", () => {
  const path = join(mkdtempSync(join(tmpdir(), "hk-torn-")), "journal.jsonl");
  const store = new FileJournalStore(path);
  store.append(ev(0));
  appendFileSync(path, "garbage\n");
  store.append(ev(1));
  assert.throws(() => new FileJournalStore(path).load(), /corrupt line 2/);
});

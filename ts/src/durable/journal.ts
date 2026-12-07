import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { Event } from "../core/types.ts";

/**
 * Append-only journal storage (design doc 12 §2).
 * The inline executor stores one JSONL file per run; every append is fsync'd
 * before the runtime continues.
 */
export interface JournalStore {
  load(): Event[];
  append(event: Event): void;
}

export class MemoryJournalStore implements JournalStore {
  readonly events: Event[] = [];
  load(): Event[] {
    return [...this.events];
  }
  append(event: Event): void {
    this.events.push(structuredClone(event));
  }
}

export class FileJournalStore implements JournalStore {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  load(): Event[] {
    if (!existsSync(this.path)) return [];
    const raw = readFileSync(this.path);
    // Every complete event ends in "\n". Bytes after the last newline are a torn
    // write: the process died mid-append, so that event never happened. Cut them
    // off, or the next append would be glued onto the partial line.
    const end = raw.lastIndexOf(0x0a) + 1;
    if (end < raw.length) truncateSync(this.path, end);
    const lines = raw.subarray(0, end).toString("utf8").split("\n").filter((l) => l.trim() !== "");
    const out: Event[] = [];
    for (const [i, line] of lines.entries()) {
      try {
        out.push(JSON.parse(line) as Event);
      } catch {
        throw new Error(`journal ${this.path}: corrupt line ${i + 1}`);
      }
    }
    return out;
  }

  append(event: Event): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, `${JSON.stringify(event)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}


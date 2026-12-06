import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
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
    const lines = readFileSync(this.path, "utf8").split("\n").filter((l) => l.trim() !== "");
    const out: Event[] = [];
    for (const [i, line] of lines.entries()) {
      try {
        out.push(JSON.parse(line) as Event);
      } catch {
        // A torn final line means the process died mid-write: the event never happened.
        if (i === lines.length - 1) break;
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


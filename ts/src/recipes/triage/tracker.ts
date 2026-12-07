import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * Issue tracker interface (L9 integration) with a local JSON implementation.
 * Adapters for GitHub, Linear and Jira implement the same interface.
 */
export type Issue = { id: string; title: string; body: string; labels: string[]; state: "open" | "closed"; reporter?: string; created_at?: string };
export type Comment = { issue_id: string; body: string; marker: string };

export interface IssueTracker {
  get(id: string): Issue | undefined;
  /** Open and recently closed issues, for duplicate search. */
  candidates(excludeId: string): Issue[];
  /** Recorded won't-fix / out-of-scope decisions (Pocock `triage`: check prior rejections). */
  wontfix(): Issue[];
  /** Idempotent: sets the full label set. */
  setLabels(id: string, labels: string[]): void;
  /** Not idempotent by itself; `marker` makes it reconcilable. */
  comment(id: string, body: string, marker: string): void;
  findComment(id: string, marker: string): Comment | undefined;
}

type Store = { issues: Issue[]; comments: Comment[] };

export class LocalIssueTracker implements IssueTracker {
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  private read(): Store {
    if (!existsSync(this.path)) return { issues: [], comments: [] };
    const s = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Store>;
    return { issues: s.issues ?? [], comments: s.comments ?? [] };
  }
  private write(s: Store): void {
    writeFileSync(this.path, JSON.stringify(s, null, 2) + "\n");
  }
  get(id: string) {
    return this.read().issues.find((i) => i.id === id);
  }
  candidates(excludeId: string) {
    return this.read().issues.filter((i) => i.id !== excludeId && !i.labels.includes("wontfix"));
  }
  wontfix() {
    return this.read().issues.filter((i) => i.labels.includes("wontfix"));
  }
  setLabels(id: string, labels: string[]) {
    const s = this.read();
    const issue = s.issues.find((i) => i.id === id);
    if (!issue) throw new Error(`no issue ${id}`);
    issue.labels = [...new Set(labels)].sort();
    this.write(s);
  }
  comment(id: string, body: string, marker: string) {
    const s = this.read();
    s.comments.push({ issue_id: id, body, marker });
    this.write(s);
  }
  findComment(id: string, marker: string) {
    return this.read().comments.find((c) => c.issue_id === id && c.marker === marker);
  }
}

/**
 * The research recipe's `evidence` strategy (design doc 24 §6): hop-by-hop research on the
 * evidence engine, driven by a requirement register the code enforces.
 *
 * - The run's documents go into an engine collection: a whole recorded corpus at once, live web
 *   pages as they are fetched.
 * - `plan_requirements` writes the sub-questions (with dependencies). `search` works on the
 *   active sub-question, carrying the answers of the ones it depends on, and shows the best
 *   unread passages in full (they count as read). `read` opens more. `resolve` closes a
 *   sub-question with an answer and passages that were read; `retire` and `reopen` need reasons.
 * - Every tool result starts with the register, so the model always sees what is open.
 *
 * Replay: tool calls replay from the journal without running, so the engine's state (the
 * collection, what was read) and the register are written to the run directory as they change
 * and restored, idempotently, before the first live call of a resumed run.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isEngineError, openWorkspace, type EvidenceHit, type RegisterNext, type RegisterOp, type RequirementRegister, type Workspace } from "../../engine/index.ts";
import { toolSpec, type Tool, type ToolOutput } from "../../runtime/tool.ts";
import { isCorpusProvider, sourceTools, type Document, type SourceProvider } from "./sources.ts";

/** Most sub-questions a run may plan (some runs wrote a dozen for a three-hop question). */
export const MAX_REQUIREMENTS = 8;

/**
 * A sub-question that hides a second hop: it asks about someone or something it must first
 * identify ("a person who…", "the man who…", two relative clauses). Each hop should ask one fact
 * about one named thing (or the answer carried from an earlier hop). Deterministic and
 * conservative: it only warns, the model decides.
 */
export function compoundHop(text: string): string | null {
  const t = ` ${text.toLowerCase().replace(/[?.!,]/g, " ")} `;
  // An indefinite description must be identified before anything can be asked about it ("a person who worked
  // during the gold rush"); a definite one naming its relation ("the company that preceded X") is one hop.
  const descriptor = /\b(a|an|some)\s+(person|man|woman|individual|figure|group|company|organization|team|player|band|artist|writer|author)\s+(who|that|which|whose|whom)\b|\b(someone|somebody|something)\s+(who|that|which)\b/.exec(t);
  if (descriptor) return `it first has to identify "${descriptor[0].trim()} …"`;
  // Two relative clauses chain two relations ("that" is left out: it is usually a determiner, "that river").
  const rel = t.match(/\s(who|whom|whose|which|where)\s/g) ?? [];
  if (rel.length >= 2) return "it has two relative clauses";
  // Two facts joined by "and" ("the region home to Israel and the location of Operation Earnest Will").
  if (/\sand\s+(the|its|their)\s+[a-z]+\s+(of|for|in)\s/.test(t)) return 'it joins two facts with "and"';
  return null;
}

/** Passages shown in full by `search` (and so counted as read). */
const SHOW_FULL = 3;
const SHOW_SNIPPETS = 3;

export type EvidenceRun = {
  /** The engine collection: one per run. */
  collection: string;
  /** Files in the run directory that make the state survive a resume. */
  files: { docs: string; read: string; register: string };
  /** Engine handle (shared per root; the engine stops when idle). */
  ws: () => Promise<Workspace>;
  /** Restore engine state from the files once per process. */
  ready?: Promise<void>;
  register: RequirementRegister;
};

const handles = new Map<string, Promise<Workspace>>();
function engineFor(root: string): Promise<Workspace> {
  let h = handles.get(root);
  if (!h) {
    h = openWorkspace({ root, persist: false });
    h.catch(() => handles.delete(root));
    handles.set(root, h);
  }
  return h;
}

/** The evidence state of a run (one per session; created on first use). */
export function evidenceRun(runId: string, runDir: string, question: string): EvidenceRun {
  const files = { docs: join(runDir, "evidence", "docs.jsonl"), read: join(runDir, "evidence", "read.jsonl"), register: join(runDir, "evidence", "register.json") };
  const register: RequirementRegister = existsSync(files.register) ? (JSON.parse(readFileSync(files.register, "utf8")) as RequirementRegister) : { question, items: [] };
  return { collection: `research:${runId}`, files, ws: () => engineFor(runDir), register };
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

function append(path: string, rows: unknown[]): void {
  if (!rows.length) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** Bring the engine up to date with the run's files (idempotent): the corpus, fetched pages, what was read. */
async function ensure(run: EvidenceRun, provider: SourceProvider): Promise<Workspace> {
  run.ready ??= (async () => {
    const ws = await run.ws();
    if (isCorpusProvider(provider)) await ws.evidence.add(run.collection, provider.all().map(toDoc));
    const fetched = lines(run.files.docs).map((l) => JSON.parse(l) as Document);
    if (fetched.length) await ws.evidence.add(run.collection, fetched.map(toDoc));
    const read = [...new Set(lines(run.files.read).map((l) => JSON.parse(l) as string))];
    if (read.length) await ws.evidence.read(run.collection, read);
  })();
  try {
    await run.ready;
  } catch (e) {
    run.ready = undefined;
    throw e;
  }
  return run.ws();
}

const toDoc = (d: Document) => ({ url: d.url, title: d.title, text: d.text, kind: d.type });

function saveRegister(run: EvidenceRun, r: RequirementRegister): void {
  run.register = r;
  mkdirSync(dirname(run.files.register), { recursive: true });
  writeFileSync(run.files.register, JSON.stringify(r, null, 1) + "\n");
}

/** The register as the model sees it at the top of every result. */
export function registerText(r: RequirementRegister, next?: RegisterNext): string {
  if (!r.items.length) return "Requirements: none yet. Break the question into sub-questions with plan_requirements (one per hop; a later hop depends_on the earlier one).";
  const rows = r.items.map((it) => {
    const mark = it.status === "resolved" ? "[x]" : it.status === "active" ? "[>]" : it.status === "retired" ? "[-]" : "[ ]";
    const after = it.depends_on?.length && it.status === "pending" ? ` (after ${it.depends_on.join(", ")})` : "";
    return `  ${mark} ${it.id} ${it.text}${it.answer ? ` → ${it.answer}` : ""}${after}`;
  });
  const n = next ?? undefined;
  const tail =
    n?.status === "answer"
      ? "Every requirement is resolved or retired: call submit_answer with the answer of the last hop."
      : n?.status === "blocked"
        ? "Open requirements depend on retired ones: retire them too or add a replacement."
        : n?.item
          ? `Now: ${n.item.id} ${n.item.text}${n.carry.length ? ` (carry: ${n.carry.join("; ")})` : ""}. Call search (it searches for ${n.item.id} by default).`
          : "";
  return `Requirements:\n${rows.join("\n")}${tail ? `\n${tail}` : ""}`;
}

function show(h: EvidenceHit, full: boolean): string {
  const text = full ? h.text : `${h.text.slice(0, 200)}${h.text.length > 200 ? "…" : ""}`;
  return `<passage id="${h.id}" title="${h.title}"${full ? "" : ' preview="true"'} untrusted="true">\n${text}\n</passage>`;
}

const err = (content: string): ToolOutput => ({ content, is_error: true });

/** The evidence strategy's tools. Live web providers keep their web_search / web_fetch; fetched pages join the collection. */
export function evidenceTools(run: EvidenceRun, provider: SourceProvider, fetched: Pick<Map<string, Document>, "get" | "set">): Tool[] {
  const next = async (r: RequirementRegister) => (await (await ensure(run, provider)).evidence.register(r)).next;
  const op = async (o: RegisterOp, check = true): Promise<ToolOutput> => {
    const ws = await ensure(run, provider);
    try {
      const out = await ws.evidence.register(run.register, o, check ? { collection: run.collection } : {});
      saveRegister(run, out.register);
      return { content: registerText(out.register, out.next) };
    } catch (e) {
      if (isEngineError(e)) return err(`${e.message.replace(/^evidence\.register: (register: )?/, "")}\n\n${registerText(run.register, await next(run.register))}`);
      throw e;
    }
  };
  const tools: Tool[] = [
    {
      spec: toolSpec({
        name: "plan_requirements",
        description:
          "Write the sub-questions that answer the question, one per hop, in order. A sub-question that needs an earlier one's answer lists it in depends_on (its search then carries that answer). Call again to add more.",
        input_schema: {
          type: "object",
          properties: {
            sub_questions: {
              type: "array",
              minItems: 1,
              items: { type: "object", properties: { id: { type: "string", description: "Optional; default R1, R2, …" }, text: { type: "string" }, depends_on: { type: "array", items: { type: "string" } } }, required: ["text"], additionalProperties: false },
            },
          },
          required: ["sub_questions"],
          additionalProperties: false,
        },
        annotations: { read_only: false, idempotent: false },
        effect: "pure",
      }),
      async run({ sub_questions }: { sub_questions: { id?: string; text: string; depends_on?: string[] }[] }) {
        if (run.register.items.length + sub_questions.length > MAX_REQUIREMENTS) {
          return err(`At most ${MAX_REQUIREMENTS} sub-questions: keep one per hop (the register has ${run.register.items.length}).\n\n${registerText(run.register, await next(run.register))}`);
        }
        let out: ToolOutput = { content: "" };
        const before = run.register.items.length;
        for (const q of sub_questions) {
          out = await op({ op: "add", text: q.text, ...(q.id ? { id: q.id } : {}), ...(q.depends_on?.length ? { depends_on: q.depends_on } : {}) }, false);
          if (out.is_error) return out;
        }
        // Hops that hide a second hop: say so now, while splitting them is cheap.
        const warn = run.register.items
          .slice(before)
          .map((it) => ({ id: it.id, why: compoundHop(it.text) }))
          .filter((w): w is { id: string; why: string } => w.why !== null);
        if (warn.length) {
          out = { content: `${out.content}\n\nCheck the plan: ${warn.map((w) => `${w.id} looks like two hops (${w.why})`).join("; ")}. Each sub-question should ask one fact about one named thing; if it must first find who or what, make that its own sub-question (add it with plan_requirements and make the later hop depend on it), or retire the compound one.` };
        }
        return out;
      },
    },
    {
      spec: toolSpec({
        name: "search",
        description: `Search the sources for the current sub-question (by default: the active requirement, carrying the answers it depends on). Give a query to search differently. The best ${SHOW_FULL} unread passages are shown in full (cite them by id); a few more are previewed (open them with read).`,
        input_schema: { type: "object", properties: { query: { type: "string" }, requirement: { type: "string", description: "Search for this requirement instead of the active one." } }, additionalProperties: false },
        annotations: { read_only: true },
        effect: "pure",
      }),
      async run({ query, requirement }: { query?: string; requirement?: string }) {
        const ws = await ensure(run, provider);
        const n = await next(run.register);
        const item = requirement ? run.register.items.find((i) => i.id === requirement) : n.item;
        const carry = item?.depends_on?.length ? item.depends_on.map((d) => run.register.items.find((i) => i.id === d)?.answer).filter((a): a is string => !!a) : [];
        const q = (query?.trim() || item?.text || run.register.question).trim();
        const hits = await ws.evidence.search(run.collection, q, { carry, unreadOnly: true, k: SHOW_FULL + SHOW_SNIPPETS });
        if (!hits.length) return { content: `${registerText(run.register, n)}\n\nNo unread passages match. Try another query, or read the bridges of what you found.` };
        const full = hits.slice(0, SHOW_FULL);
        await ws.evidence.read(run.collection, full.map((h) => h.id));
        append(run.files.read, full.map((h) => h.id));
        const body = [...full.map((h) => show(h, true)), ...hits.slice(SHOW_FULL).map((h) => show(h, false))].join("\n");
        return { content: `${registerText(run.register, n)}\n\nSearch: ${q}${carry.length ? ` (carrying: ${carry.join("; ")})` : ""}\n${body}` };
      },
    },
    {
      spec: toolSpec({
        name: "read",
        description: "Read passages in full by id (from search previews), or a whole source by url.",
        input_schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, minItems: 1 } }, required: ["ids"], additionalProperties: false },
        annotations: { read_only: true },
        effect: "pure",
      }),
      async run({ ids }: { ids: string[] }) {
        const ws = await ensure(run, provider);
        try {
          const ps = await ws.evidence.read(run.collection, ids);
          append(run.files.read, ps.map((p) => p.id));
          return { content: ps.map((p) => show({ ...p, score: 0, ranks: {} }, true)).join("\n") };
        } catch (e) {
          if (isEngineError(e)) return err(`${e.message}. Use ids exactly as search shows them (url#n).`);
          throw e;
        }
      },
    },
    {
      spec: toolSpec({
        name: "resolve",
        description: "Close a sub-question with its answer and the ids of passages you read that show it.",
        input_schema: { type: "object", properties: { id: { type: "string" }, answer: { type: "string" }, evidence: { type: "array", items: { type: "string" }, minItems: 1 } }, required: ["id", "answer", "evidence"], additionalProperties: false },
        annotations: { read_only: false, idempotent: false },
        effect: "pure",
      }),
      run: ({ id, answer, evidence }: { id: string; answer: string; evidence: string[] }) => op({ op: "resolve", id, answer, evidence }),
    },
    {
      spec: toolSpec({
        name: "retire",
        description: "Drop a sub-question that turned out not to be needed or not to be answerable, with the reason and the passages that show it.",
        input_schema: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" }, evidence: { type: "array", items: { type: "string" }, minItems: 1 } }, required: ["id", "reason", "evidence"], additionalProperties: false },
        annotations: { read_only: false, idempotent: false },
        effect: "pure",
      }),
      run: ({ id, reason, evidence }: { id: string; reason: string; evidence: string[] }) => op({ op: "retire", id, reason, evidence }),
    },
    {
      spec: toolSpec({
        name: "reopen",
        description: "Reopen a resolved sub-question whose answer turned out wrong (sub-questions built on it reopen too).",
        input_schema: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id", "reason"], additionalProperties: false },
        annotations: { read_only: false, idempotent: false },
        effect: "pure",
      }),
      run: ({ id, reason }: { id: string; reason: string }) => op({ op: "reopen", id, reason }, false),
    },
  ];
  if (isCorpusProvider(provider)) return tools;
  // A live provider: its search finds pages; fetching one adds it to the collection, so the engine searches it too.
  const [webSearch, webFetch] = sourceTools(provider, fetched);
  const fetchInto: Tool = {
    ...webFetch!,
    async run(input, ctx) {
      const out = await webFetch!.run(input, ctx);
      const d = fetched.get(String((input as { url: string }).url));
      if (!out.is_error && d) {
        const ws = await ensure(run, provider);
        const r = await ws.evidence.add(run.collection, [toDoc(d)]);
        if (r.added) append(run.files.docs, [d]);
      }
      return out;
    },
  };
  return [...tools, webSearch!, fetchInto];
}

/**
 * Where to read next when the model is stuck: unread passages linked (through the entities they
 * share) to the evidence of the resolved hops, focused on the first open sub-question.
 */
export async function nextReads(run: EvidenceRun, k = 4): Promise<{ id: string; title: string; text: string }[]> {
  const ws = await run.ws();
  const from = [...new Set(run.register.items.filter((i) => i.status === "resolved").flatMap((i) => i.evidence ?? []))];
  if (!from.length && !run.register.items.length) return [];
  const open = run.register.items.find((i) => i.status === "active" || i.status === "pending");
  const out = (hits: EvidenceHit[]) => hits.map((h) => ({ id: h.id, title: h.title, text: h.text.slice(0, 240) }));
  try {
    const hits = await ws.evidence.bridges(run.collection, from, { ...(open ? { focus: open.text } : {}), k });
    if (hits.length || !open) return out(hits);
    // Nothing links to what was found: search for the open sub-question with the answers it depends on.
    const carry = (open.depends_on ?? []).map((d) => run.register.items.find((i) => i.id === d)?.answer).filter((a): a is string => !!a);
    return out(await ws.evidence.search(run.collection, open.text, { carry, unreadOnly: true, k }));
  } catch {
    return [];
  }
}

/** The register as recorded at the time of a gate check (journaled by the caller). */
export function snapshotRegister(run: EvidenceRun): RequirementRegister {
  return structuredClone(run.register);
}

/**
 * The last hops: resolved requirements no other resolved requirement depends on. A plan that
 * declares no dependencies at all is a sequence, so only its last resolved requirement counts
 * (otherwise every hop, intermediate ones included, would pass as "the last").
 */
export function terminals(r: RequirementRegister): { id: string; answer: string; evidence: string[] }[] {
  const resolved = r.items.filter((i) => i.status === "resolved" && i.answer);
  const out = (i: (typeof resolved)[number]) => ({ id: i.id, answer: i.answer!, evidence: i.evidence ?? [] });
  if (!r.items.some((i) => i.depends_on?.length)) return resolved.length ? [out(resolved.at(-1)!)] : [];
  const usedBy = new Set(resolved.flatMap((i) => i.depends_on ?? []));
  return resolved.filter((i) => !usedBy.has(i.id)).map(out);
}

const TOKEN = /[\p{L}\p{N}]+/gu;
const JOINERS = new Set(["and", "or", "of", "the", "de", "la", "du", "von", "van", "al", "el"]);
const norm = (t: string) => t.toLowerCase();

/**
 * Land the answer in the source's own words (deterministic): when the answer does not occur
 * verbatim in the passages its last hop cited, take the passage span closest to it: the best
 * token-F1 window of about the answer's length that keeps every number in the answer, if its F1
 * is at least 0.6 ("February 11, 1929" → "11 February 1929" when the passage says so). A span
 * that adds a number ("January 2015" → "January 3, 2015") is never taken, and answers longer than
 * five tokens stand as given. Exact-match graders and readers both want the source's wording.
 */
export function landAnswer(answer: string, passages: string[]): { answer: string; from?: string } {
  const a = answer.trim();
  const at = [...a.matchAll(TOKEN)].map((m) => norm(m[0]));
  // Short answers only (names, dates, numbers, short phrases): a long phrase is rewrapped, not landed.
  if (!a || !at.length || at.length > 5 || !passages.length) return { answer: a };
  const flat = (t: string) => [...t.matchAll(TOKEN)].map((m) => norm(m[0])).join(" ");
  if (passages.some((p) => ` ${flat(p)} `.includes(` ${at.join(" ")} `))) return { answer: a };
  const numbers = at.filter((t) => /\d/.test(t));
  // The head (before a comma or parenthesis) must survive whole; only a trailing qualifier may go ("La Goulette, Tunis" → "La Goulette").
  const head = [...(a.split(/,|\s\(/)[0] ?? a).matchAll(TOKEN)].map((m) => norm(m[0])).filter((t) => !JOINERS.has(t));
  let best: { f1: number; len: number; text: string } | null = null;
  for (const p of passages) {
    const toks = [...p.matchAll(TOKEN)].map((m) => ({ t: norm(m[0]), start: m.index!, end: m.index! + m[0].length }));
    for (let n = Math.max(1, at.length - 2); n <= at.length + 2; n++) {
      for (let i = 0; i + n <= toks.length; i++) {
        const win = toks.slice(i, i + n);
        const wt = win.map((w) => w.t);
        // Keep every number of the answer and add none: landing restores wording, it never adds facts.
        if (numbers.some((x) => !wt.includes(x)) || wt.some((x) => /\d/.test(x) && !numbers.includes(x))) continue;
        const counts = new Map<string, number>();
        for (const t of at) counts.set(t, (counts.get(t) ?? 0) + 1);
        let same = 0;
        for (const t of wt) {
          const c = counts.get(t) ?? 0;
          if (c > 0) {
            same++;
            counts.set(t, c - 1);
          }
        }
        if (!same) continue;
        const prec = same / wt.length;
        const rec = same / at.length;
        const f1 = (2 * prec * rec) / (prec + rec);
        // The span may reorder or drop the answer's words and use joiners ("1898 and 1959" for "1898 or
        // 1959"), but bring in no other word: "2015, to January" is not a landing of "January 2015".
        if (wt.some((x) => !at.includes(x) && !JOINERS.has(x))) continue;
        if (head.some((x) => !wt.includes(x))) continue;
        if (!at.includes(wt[0]!) || !at.includes(wt.at(-1)!)) continue;
        const text = p.slice(win[0]!.start, win.at(-1)!.end);
        if (!best || f1 > best.f1 + 1e-9 || (Math.abs(f1 - best.f1) < 1e-9 && text.length < best.text.length)) best = { f1, len: n, text };
      }
    }
  }
  return best && best.f1 >= 0.6 ? { answer: best.text, from: a } : { answer: a };
}

import { ToolCallResult } from "../types";

/** Tools with no side effects on the vault, the store or the user's balance beyond metering. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "verso_search_vault",
  "verso_read_note",
  "verso_read_file_context",
  "verso_get_style",
  "verso_canvas_read",
  "academic_search",
  "arxiv_search",
  "web_search",
  "web_fetch",
]);

/**
 * Runs one model turn's tool calls. A turn made only of read-only tools runs concurrently; any write
 * keeps the whole turn sequential, so edits see the reads and revisions the model ordered them after.
 * Results always come back in call order.
 */
export async function runToolCalls<C extends { name: string }>(
  calls: C[],
  run: (call: C) => Promise<ToolCallResult>,
): Promise<ToolCallResult[]> {
  if (calls.length > 1 && calls.every((c) => READ_ONLY_TOOLS.has(c.name))) {
    return Promise.all(calls.map(run));
  }
  const results: ToolCallResult[] = [];
  for (const call of calls) results.push(await run(call));
  return results;
}

/** External lookups whose answer cannot change within one run; vault reads can, after an edit. */
const REPEATABLE_LOOKUPS: ReadonlySet<string> = new Set([
  "academic_search",
  "arxiv_search",
  "web_search",
  "web_fetch",
  "pdf_vision",
]);

export const DUPLICATE_CALL_NOTE = "duplicate call, result unchanged";

/** Serializes args with object keys sorted, so `{url, maxChars}` and `{maxChars, url}` are one call. */
function stableKey(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** A failed lookup is retried once (a timeout or 5xx may pass); the same failure twice is final for the run. */
const FAILURES_BEFORE_CACHING = 2;

/**
 * Answers an identical repeat of an external lookup within one run from an earlier call instead of
 * spending another request, and tells the model so: a model retrying the same fetch stops looping.
 */
export class RepeatedCallGuard {
  private calls = new Map<string, Promise<ToolCallResult>>();
  private failures = new Map<string, number>();

  run(name: string, args: Record<string, unknown>, execute: () => Promise<ToolCallResult>): Promise<ToolCallResult> {
    if (!REPEATABLE_LOOKUPS.has(name)) return execute();
    const key = `${name}\u0000${stableKey(args)}`;
    const earlier = this.calls.get(key);
    if (earlier) return earlier.then((result) => ({ ...result, note: DUPLICATE_CALL_NOTE }));
    const pending = execute().then((result) => {
      if (!result.ok) {
        const failures = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, failures);
        if (failures < FAILURES_BEFORE_CACHING) this.calls.delete(key);
      }
      return result;
    });
    this.calls.set(key, pending);
    return pending;
  }
}

const FOLDABLE_TOOLS = new Set(["web_fetch", "verso_read_file_context"]);
export const FOLD_THRESHOLD_CHARS = 2_500;
/** Newest large results kept whole: the page being read plus the one before it. */
const KEEP_LATEST = 2;
const PREVIEW_CHARS = 300;

interface TrackedResult {
  seen: boolean;
  fold: () => void;
}

/**
 * Shrinks old large web_fetch / PDF results in the running transcript so each step's prefill stops
 * growing with every page the agent has already read. A result is only folded after the model has
 * seen it in full at least once, and the newest two stay whole.
 */
export class LargeResultFolder {
  private tracked: TrackedResult[] = [];

  track(
    name: string,
    args: Record<string, unknown>,
    result: ToolCallResult,
    replace: (folded: Record<string, unknown>) => void,
  ): void {
    if (!FOLDABLE_TOOLS.has(name) || !result.ok) return;
    if (JSON.stringify(result).length <= FOLD_THRESHOLD_CHARS) return;
    this.tracked.push({ seen: false, fold: () => replace(foldToolResult(name, args, result)) });
  }

  /** Call right before each model request. */
  beforeRequest(): void {
    const keepFrom = Math.max(0, this.tracked.length - KEEP_LATEST);
    this.tracked = this.tracked.filter((entry, i) => {
      if (i < keepFrom && entry.seen) {
        entry.fold();
        return false;
      }
      return true;
    });
    for (const entry of this.tracked) entry.seen = true;
  }
}

export function foldToolResult(
  name: string,
  args: Record<string, unknown>,
  result: ToolCallResult,
): Record<string, unknown> {
  const data = (result.data ?? {}) as Record<string, unknown>;
  const pick = (source: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));

  let preview: string;
  let facts: Record<string, unknown>;
  if (name === "web_fetch") {
    facts = {
      ...pick(args, ["url", "find", "offset"]),
      ...pick(data, ["title", "totalChars", "offset", "hasMore", "nextOffset", "matched", "matchOffset"]),
    };
    preview = typeof data.markdown === "string" ? data.markdown : "";
  } else {
    const pdf = (data.pdf ?? {}) as Record<string, unknown>;
    const pages = Array.isArray(pdf.pages) ? (pdf.pages as Array<{ page?: number; text?: string }>) : [];
    facts = {
      ...pick(data, ["path"]),
      ...pick(args, ["page", "pageEnd", "query"]),
      ...pick(pdf, ["pageCount", "matched", "nextPage"]),
      ...(pages.length > 0 ? { pagesShown: pages.map((p) => p.page) } : {}),
      ...pdfHeadings(pdf.pageIndex),
      ...(Array.isArray(pdf.matches)
        ? { matchedPages: (pdf.matches as Array<{ page?: number }>).map((m) => m.page) }
        : {}),
    };
    preview = pages[0]?.text ?? (typeof data.content === "string" ? data.content : "");
  }
  return {
    ok: true,
    folded: true,
    note: `Earlier ${name} result folded to keep context small; call ${name} again with the same arguments to re-read it.`,
    ...facts,
    preview: preview.replace(/\s+/g, " ").slice(0, PREVIEW_CHARS),
  };
}

/** The page index's section headings, flattened, so a folded default read still says where each section starts. */
function pdfHeadings(pageIndex: unknown): Record<string, string[]> {
  if (!Array.isArray(pageIndex)) return {};
  const headings = (pageIndex as Array<{ page?: number; headings?: string[] }>)
    .flatMap((entry) => (entry.headings ?? []).map((h) => `p.${entry.page} ${h}`))
    .slice(0, 30);
  return headings.length > 0 ? { headings } : {};
}

/** Size of the range a write replaced, as counts only: never the note's text. */
export interface EditSizeMetrics {
  targetLines: number;
  targetChars: number;
  replacementLines: number;
}

export function measureEdit(
  name: string,
  args: Record<string, unknown>,
  result: ToolCallResult,
): EditSizeMetrics | null {
  if (!result.ok) return null;
  const lines = (text: string) => (text ? text.split("\n").length : 0);
  if (name === "verso_propose_suggestion") {
    // The executor narrows the range before storing it; measure what the reviewer actually sees.
    const stored = (result.data as { suggestion?: { targetText?: unknown; replacementText?: unknown } } | undefined)
      ?.suggestion;
    const target = typeof stored?.targetText === "string" ? stored.targetText : textArg(args.targetText);
    const replacement =
      typeof stored?.replacementText === "string" ? stored.replacementText : textArg(args.replacementText);
    return { targetLines: lines(target), targetChars: target.length, replacementLines: lines(replacement) };
  }
  if (name === "verso_edit_note" && Array.isArray(args.edits)) {
    const metrics: EditSizeMetrics = { targetLines: 0, targetChars: 0, replacementLines: 0 };
    for (const edit of args.edits as Array<Record<string, unknown>>) {
      const target = textArg(edit?.targetText);
      metrics.targetLines += lines(target);
      metrics.targetChars += target.length;
      metrics.replacementLines += lines(textArg(edit?.replacementText));
    }
    return metrics;
  }
  return null;
}

function textArg(value: unknown): string {
  return typeof value === "string" ? value : "";
}

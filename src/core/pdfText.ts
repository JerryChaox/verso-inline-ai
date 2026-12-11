/**
 * Local PDF text for verso_read_file_context. Works on any pdf.js-shaped document so the
 * page selection, search and size limits are testable without Obsidian's bundled pdf.js.
 */

export interface PdfTextContentLike {
  items: unknown[];
}

export interface PdfPageLike {
  getTextContent(): Promise<PdfTextContentLike>;
  cleanup?(): unknown;
}

export interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
  destroy(): Promise<void>;
}

export interface PdfReadOptions {
  page?: number;
  pageEnd?: number;
  query?: string;
}

export interface PdfPageText {
  page: number;
  chars: number;
  text: string;
  truncated?: boolean;
}

export interface PdfPageIndexEntry {
  page: number;
  chars: number;
  firstLine: string;
  headings?: string[];
}

export interface PdfQueryMatch {
  page: number;
  count: number;
  snippet: string;
}

export interface PdfTextView {
  pageCount: number;
  pages: PdfPageText[];
  pageIndex?: PdfPageIndexEntry[];
  pageIndexTruncated?: boolean;
  query?: string;
  matched?: boolean;
  matches?: PdfQueryMatch[];
  nextPage?: number;
  unreadablePages?: number[];
  hint?: string;
}

export const PDF_LIMITS = {
  totalChars: 16_000,
  pageChars: 4_000,
  pagesPerCall: 5,
  previewPages: 2,
  queryPages: 3,
  maxMatches: 20,
  /** Pages read for the default index and for query search; later pages need an explicit `page`. */
  scanPages: 300,
  queryChars: 200,
} as const;

const NO_TEXT_LAYER_HINT =
  "The pages read have no extractable text (likely a scanned PDF). Do not guess their content: tell the user, and suggest OCR or clipping the page as a figure for pdf_vision.";

type PageReader = (pageNumber: number) => Promise<string>;

/** Opens the document, reads only what the request needs, and always releases pdf.js memory. */
export async function readPdfText(
  open: () => Promise<PdfDocumentLike>,
  opts: PdfReadOptions,
): Promise<PdfTextView> {
  const doc = await open();
  const unreadablePages: number[] = [];
  let readPages = 0;
  let readChars = 0;
  // One damaged page must not hide the rest of the document.
  const read: PageReader = async (pageNumber) => {
    try {
      const text = await pageText(doc, pageNumber);
      readPages++;
      readChars += text.length;
      return text;
    } catch {
      unreadablePages.push(pageNumber);
      return "";
    }
  };
  try {
    const view = await buildPdfView(doc, opts, read);
    if (unreadablePages.length > 0) view.unreadablePages = unreadablePages;
    if (readPages > 0 && readChars === 0) view.hint = NO_TEXT_LAYER_HINT;
    return view;
  } finally {
    // A failing destroy must not replace the text already extracted.
    await doc.destroy().catch(() => undefined);
  }
}

async function buildPdfView(doc: PdfDocumentLike, opts: PdfReadOptions, read: PageReader): Promise<PdfTextView> {
  const pageCount = doc.numPages;
  const query = opts.query?.trim().slice(0, PDF_LIMITS.queryChars) ?? "";
  const pattern = query ? queryPattern(query) : null;

  if (opts.page !== undefined) {
    const first = clampPage(opts.page, pageCount);
    const requestedEnd = opts.pageEnd !== undefined ? clampPage(opts.pageEnd, pageCount) : first;
    const last = Math.min(Math.max(first, requestedEnd), first + PDF_LIMITS.pagesPerCall - 1);
    const texts: Array<{ page: number; text: string }> = [];
    for (let p = first; p <= last; p++) texts.push({ page: p, text: await read(p) });

    const view: PdfTextView = { pageCount, pages: [] };
    let budget: number = PDF_LIMITS.totalChars;
    for (const { page, text } of texts) {
      if (budget <= 0) break;
      view.pages.push(clipPage(page, text, Math.min(PDF_LIMITS.pageChars, budget), pattern));
      budget -= view.pages[view.pages.length - 1].text.length;
    }
    const lastShown = view.pages[view.pages.length - 1]?.page ?? first - 1;
    const wantedEnd = Math.min(Math.max(first, requestedEnd), pageCount);
    if (lastShown < wantedEnd) view.nextPage = lastShown + 1;
    if (pattern) {
      view.query = query;
      view.matched = texts.some(({ text }) => countMatches(text, pattern) > 0);
    }
    return view;
  }

  const scanned = Math.min(pageCount, PDF_LIMITS.scanPages);
  const texts: string[] = [];
  for (let p = 1; p <= scanned; p++) texts.push(await read(p));

  if (pattern) {
    const hits = texts
      .map((text, i) => ({ page: i + 1, text, count: countMatches(text, pattern) }))
      .filter((h) => h.count > 0);
    const view: PdfTextView = { pageCount, pages: [], query, matched: hits.length > 0 };
    if (hits.length === 0) {
      view.hint = `"${query}" was not found in pages 1-${scanned}. Read pageIndex via a call without query, or pass page.`;
      return view;
    }
    view.matches = hits.slice(0, PDF_LIMITS.maxMatches).map((h) => ({
      page: h.page,
      count: h.count,
      snippet: matchSnippet(h.text, pattern),
    }));
    const ranked = [...hits].sort((a, b) => headingScore(b.text, pattern) - headingScore(a.text, pattern));
    let budget: number = PDF_LIMITS.totalChars;
    for (const hit of ranked.slice(0, PDF_LIMITS.queryPages)) {
      if (budget <= 0) break;
      view.pages.push(clipPage(hit.page, hit.text, Math.min(PDF_LIMITS.pageChars, budget), pattern));
      budget -= view.pages[view.pages.length - 1].text.length;
    }
    if (hits.length > view.pages.length) {
      view.hint = "Other matching pages are listed in matches; pass page (and query) to read one.";
    }
    return view;
  }

  const view: PdfTextView = { pageCount, pages: [] };
  let budget: number = PDF_LIMITS.totalChars;
  for (let p = 1; p <= Math.min(PDF_LIMITS.previewPages, scanned); p++) {
    view.pages.push(clipPage(p, texts[p - 1], PDF_LIMITS.pageChars, null));
    budget -= view.pages[view.pages.length - 1].text.length;
  }
  const running = runningHeaders(texts);
  const index: PdfPageIndexEntry[] = [];
  for (let i = 0; i < texts.length; i++) {
    const entry = indexEntry(i + 1, texts[i], running);
    budget -= JSON.stringify(entry).length;
    if (budget < 0) {
      view.pageIndexTruncated = true;
      break;
    }
    index.push(entry);
  }
  view.pageIndex = index;
  if (scanned < pageCount) view.pageIndexTruncated = true;
  if (pageCount > view.pages.length) {
    view.hint = `Pass query (e.g. a section number or heading) to find the right page, or page/pageEnd (up to ${PDF_LIMITS.pagesPerCall} pages) to read it.`;
  }
  return view;
}

async function pageText(doc: PdfDocumentLike, pageNumber: number): Promise<string> {
  const page = await doc.getPage(pageNumber);
  try {
    const content = await page.getTextContent();
    return joinTextItems(content.items);
  } finally {
    page.cleanup?.();
  }
}

/**
 * Rebuilds reading lines from pdf.js text items. `hasEOL` is authoritative when pdf.js provides it;
 * only older builds without it fall back to a y-jump, which would also split sub/superscripts.
 */
export function joinTextItems(items: unknown[]): string {
  let out = "";
  let lastY: number | null = null;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as { str?: unknown; hasEOL?: unknown; transform?: unknown };
    if (typeof item.str !== "string") continue;
    const y = Array.isArray(item.transform) && typeof item.transform[5] === "number" ? item.transform[5] : null;
    const jumped = lastY !== null && y !== null && Math.abs(y - lastY) > 1;
    if (typeof item.hasEOL !== "boolean" && jumped && !out.endsWith("\n")) out += "\n";
    out += item.str;
    if (item.hasEOL === true) out += "\n";
    if (y !== null) lastY = y;
  }
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function clampPage(value: number, pageCount: number): number {
  return Math.min(Math.max(1, Math.floor(value)), Math.max(1, pageCount));
}

/** Case-insensitive, and tolerant of the irregular spacing pdf.js produces inside a phrase. */
function queryPattern(query: string): RegExp {
  const source = query
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s*");
  return new RegExp(source, "giu");
}

function countMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  return text.match(pattern)?.length ?? 0;
}

function firstMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  pattern.lastIndex = 0;
  return pattern.exec(text);
}

function matchSnippet(text: string, pattern: RegExp): string {
  const hit = firstMatch(text, pattern);
  if (!hit) return "";
  const start = Math.max(0, hit.index - 120);
  const end = Math.min(text.length, hit.index + hit[0].length + 160);
  return `${start > 0 ? "…" : ""}${text.slice(start, hit.index)}**${hit[0]}**${text.slice(
    hit.index + hit[0].length,
    end,
  )}${end < text.length ? "…" : ""}`.replace(/\n/g, " ");
}

/**
 * A page that opens a line with the query (a section heading) outranks one that only mentions it,
 * and a table-of-contents line (dot leaders or a trailing page number) does not count as a heading.
 */
function headingScore(text: string, pattern: RegExp): number {
  let score = 0;
  for (const line of text.split("\n")) {
    pattern.lastIndex = 0;
    const hit = pattern.exec(line);
    if (hit && SECTION_PREFIX.test(line.slice(0, hit.index)) && !/(\.\s*){3,}|\s\d{1,4}$/.test(line)) score = 1;
  }
  return score;
}

function clipPage(page: number, text: string, limit: number, pattern: RegExp | null): PdfPageText {
  if (text.length <= limit) return { page, chars: text.length, text };
  let start = 0;
  const hit = pattern ? firstMatch(text, pattern) : null;
  if (hit) start = Math.max(0, Math.min(hit.index - 300, text.length - limit));
  return { page, chars: text.length, text: text.slice(start, start + limit), truncated: true };
}

/** Lines repeated on many pages (journal running heads, footers) say nothing about the page. */
function runningHeaders(texts: string[]): Set<string> {
  const seen = new Map<string, number>();
  for (const text of texts) {
    for (const line of new Set(text.split("\n").slice(0, 3))) seen.set(line, (seen.get(line) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(texts.length * 0.3));
  return new Set([...seen].filter(([, n]) => n >= threshold).map(([line]) => line));
}

/** What may precede the query on a heading line: nothing, or the section's own number. */
const SECTION_PREFIX = /^\s*(?:(?:\d+(?:\.\d+)*\.?|[IVX]+\.|§\s*\d+(?:\.\d+)*)\s*)?$/u;
const SECTION_HEADING = /^(?:\d+(?:\.\d+)*\.?|[IVX]+\.|§\s*\d+(?:\.\d+)*)\s+\S/u;

function indexEntry(page: number, text: string, running: Set<string>): PdfPageIndexEntry {
  const lines = text.split("\n");
  const firstLine =
    lines.find((line) => !running.has(line) && !/^\d{1,4}$/.test(line) && line.length > 1) ?? "";
  const headings = lines
    .filter((line) => SECTION_HEADING.test(line) && line.length <= 80 && !/(\.\s*){3,}/.test(line))
    .slice(0, 3);
  return {
    page,
    chars: text.length,
    firstLine: firstLine.slice(0, 80),
    ...(headings.length > 0 ? { headings } : {}),
  };
}

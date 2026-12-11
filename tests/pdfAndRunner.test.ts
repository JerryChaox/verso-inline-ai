import { beforeEach, describe, expect, it, vi } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}

const requestUrl = vi.fn();
const loadPdfJs = vi.fn();
vi.mock("obsidian", () => ({
  Notice: class {},
  Platform: { isMacOS: true, isWin: false, isLinux: false },
  requestUrl: (req: unknown) => requestUrl(req),
  loadPdfJs: () => loadPdfJs(),
  normalizePath: (p: string) => p,
  TFile: class {},
  MarkdownView: class {},
}));

import { buildReviewPrompt } from "../src/core/prompt";
import { joinTextItems, PDF_LIMITS, PdfDocumentLike, readPdfText } from "../src/core/pdfText";
import { VersoToolExecutor } from "../src/core/tools";
import { ObsidianVaultBridge, type FileContextInfo, type VaultBridge } from "../src/core/vaultBridge";
import { TFile, type App } from "obsidian";
import { BuiltinAgentRunner } from "../src/engine/builtinRunner";
import { LargeResultFolder, measureEdit, runToolCalls } from "../src/engine/toolBatch";
import { setLocaleOverrideForTest } from "../src/i18n";
import { VersoStore } from "../src/state/store";
import type { ToolCallResult } from "../src/types";

setLocaleOverrideForTest("en");

/** A pdf.js-shaped document whose pages are lists of lines, emitted as text items with hasEOL. */
function fakePdf(pages: string[][], opts: { failOnPage?: number; failDestroy?: boolean } = {}) {
  const state = { destroyed: 0, pagesRead: [] as number[], cleanedUp: 0 };
  const doc: PdfDocumentLike = {
    numPages: pages.length,
    async getPage(n: number) {
      if (n === opts.failOnPage) throw new Error("corrupt page");
      state.pagesRead.push(n);
      return {
        async getTextContent() {
          return { items: pages[n - 1].map((line) => ({ str: line, hasEOL: true })) };
        },
        cleanup() {
          state.cleanedUp++;
        },
      };
    },
    async destroy() {
      state.destroyed++;
      if (opts.failDestroy) throw new Error("worker gone");
    },
  };
  return { doc, state, open: async () => doc };
}

const JOURNAL_HEAD = "Journal of Risk and Insurance";
const paper = [
  [JOURNAL_HEAD, "Universal Scaling Law", "Abstract", "We study how insurance choices scale."],
  [JOURNAL_HEAD, "Contents", "4.2 Insurance choices .......... 4", "5 Boundary Conditions ..... 5"],
  [JOURNAL_HEAD, "3", "3 Core Finding", "E = m c^2 holds for every cohort."],
  [JOURNAL_HEAD, "4", "4.1 Data", "4.2 Insurance choices", "Households with liquid savings insure less."],
  [JOURNAL_HEAD, "5", "5 Boundary Conditions", "The law fails below 10 participants."],
];

describe("Local PDF text extraction", () => {
  it("defaults to pageCount, the first two pages and a page index that skips running heads", async () => {
    const { open, state } = fakePdf(paper);
    const view = await readPdfText(open, {});

    expect(view.pageCount).toBe(5);
    expect(view.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(view.pages[0].text).toContain("Universal Scaling Law");
    expect(view.pageIndex).toHaveLength(5);
    expect(view.pageIndex![3]).toEqual({
      page: 4,
      chars: expect.any(Number),
      firstLine: "4.1 Data",
      headings: ["4.1 Data", "4.2 Insurance choices"],
    });
    // Table-of-contents lines (dot leaders) are not headings.
    expect(view.pageIndex![1].headings).toBeUndefined();
    expect(view.hint).toContain("query");
    expect(state.destroyed).toBe(1);
    expect(state.cleanedUp).toBe(5);
  });

  it("finds a section across pages, ranking the heading page over the contents page", async () => {
    const { open } = fakePdf(paper);
    const view = await readPdfText(open, { query: "insurance  CHOICES" });

    expect(view.matched).toBe(true);
    expect(view.matches!.map((m) => m.page)).toEqual([1, 2, 4]);
    expect(view.pages[0].page).toBe(4);
    expect(view.pages[0].text).toContain("Households with liquid savings insure less.");
    expect(view.matches![2].snippet).toContain("4.1 Data 4.2 **Insurance choices** Households");

    const boundary = await readPdfText(fakePdf(paper).open, { query: "Boundary Conditions" });
    expect(boundary.pages[0].page).toBe(5);
    expect(boundary.pages[0].text).toContain("fails below 10 participants");
  });

  it("reports a query miss plainly without page bodies", async () => {
    const view = await readPdfText(fakePdf(paper).open, { query: "Robustness" });
    expect(view).toMatchObject({ pageCount: 5, matched: false, pages: [] });
    expect(view.hint).toContain("not found");
  });

  it("reads only the requested page range, at most five pages", async () => {
    const many = Array.from({ length: 12 }, (_, i) => [`Page ${i + 1} body`]);
    const { open, state } = fakePdf(many);
    const view = await readPdfText(open, { page: 3, pageEnd: 11 });

    expect(view.pages.map((p) => p.page)).toEqual([3, 4, 5, 6, 7]);
    expect(view.nextPage).toBe(8);
    expect(state.pagesRead).toEqual([3, 4, 5, 6, 7]);

    const single = await readPdfText(fakePdf(paper).open, { page: 3 });
    expect(single.pages).toEqual([{ page: 3, chars: expect.any(Number), text: expect.stringContaining("Core Finding") }]);
    expect(single.nextPage).toBeUndefined();
    expect((await readPdfText(fakePdf(paper).open, { page: 99 })).pages[0].page).toBe(5);
  });

  it("caps each page at 4,000 chars and the whole response at 16,000", async () => {
    const dense = Array.from({ length: 6 }, (_, i) => [`${i + 1} Section`, "w".repeat(5_000)]);
    const range = await readPdfText(fakePdf(dense).open, { page: 1, pageEnd: 5 });
    const shown = range.pages.reduce((n, p) => n + p.text.length, 0);
    expect(shown).toBeLessThanOrEqual(PDF_LIMITS.totalChars);
    expect(range.pages.every((p) => p.text.length <= PDF_LIMITS.pageChars && p.truncated)).toBe(true);
    expect(range.pages.map((p) => p.page)).toEqual([1, 2, 3, 4]);
    expect(range.nextPage).toBe(5);

    const preview = await readPdfText(fakePdf(dense).open, {});
    expect(JSON.stringify(preview).length).toBeLessThan(PDF_LIMITS.totalChars + 1_000);

    const longPage = [["intro", "a".repeat(6_000), "Needle heading", "b".repeat(3_000)]];
    const centered = await readPdfText(fakePdf(longPage).open, { page: 1, query: "needle" });
    expect(centered.pages[0].text).toContain("Needle heading");
    expect(centered.matched).toBe(true);
  });

  it("skips a page that fails to parse, reports it, and still destroys the document", async () => {
    const { open, state } = fakePdf(paper, { failOnPage: 2 });
    const view = await readPdfText(open, { query: "Boundary Conditions" });
    expect(view.unreadablePages).toEqual([2]);
    expect(view.pages[0].page).toBe(5);
    expect(state.destroyed).toBe(1);
  });

  it("keeps the extracted text when destroy itself fails", async () => {
    const { open, state } = fakePdf(paper, { failDestroy: true });
    const view = await readPdfText(open, { page: 3 });
    expect(view.pages[0].text).toContain("Core Finding");
    expect(state.destroyed).toBe(1);
  });

  it("tells the agent a scanned PDF has no text layer instead of an empty answer", async () => {
    const scanned = [[], [], []];
    for (const opts of [{}, { query: "Results" }, { page: 2 }]) {
      const view = await readPdfText(fakePdf(scanned).open, opts);
      expect(view.hint).toContain("no extractable text");
      expect(view.hint).toContain("pdf_vision");
    }
    expect((await readPdfText(fakePdf(paper).open, {})).hint).not.toContain("no extractable text");
  });

  it("searches only the first 200 chars of an oversized query", async () => {
    const view = await readPdfText(fakePdf(paper).open, { query: "Boundary Conditions" + "z".repeat(50_000) });
    expect(view.query).toHaveLength(200);
    expect(view.matched).toBe(false);
  });

  it("frees the pdf.js loading task when an encrypted or corrupt file fails to open", async () => {
    const file = Object.assign(new TFile(), { path: "p.pdf", extension: "pdf", stat: { size: 3 } });
    const app = {
      vault: { getAbstractFileByPath: () => file, readBinary: async () => new ArrayBuffer(3) },
    } as unknown as App;
    const destroy = vi.fn(async () => {});
    loadPdfJs.mockResolvedValue({
      getDocument: () => ({ promise: Promise.reject(new Error("PasswordException " + "x".repeat(5_000))), destroy }),
    });
    const info = await new ObsidianVaultBridge(app).getFileContext("p.pdf");
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(info?.pdfError).toMatch(/^Could not extract PDF text: PasswordException x+$/);
    expect(info!.pdfError!.length).toBeLessThan(250);
  });

  it("rebuilds lines from y positions when pdf.js gives no hasEOL", () => {
    const items = [
      { str: "4.2", transform: [1, 0, 0, 1, 50, 700] },
      { str: " Insurance choices", transform: [1, 0, 0, 1, 70, 700] },
      { str: "Body   text", transform: [1, 0, 0, 1, 50, 680] },
      { type: "beginMarkedContent" },
    ];
    expect(joinTextItems(items)).toBe("4.2 Insurance choices\nBody text");
  });

  it("passes page / pageEnd / query from tool arguments to the vault", async () => {
    const seen: unknown[] = [];
    const vault = {
      getFileContext: async (path: string, pdf: unknown): Promise<FileContextInfo> => {
        seen.push(pdf);
        return { path, extension: "pdf", size: 1, isText: false };
      },
    } as unknown as VaultBridge;
    const executor = new VersoToolExecutor(new VersoStore(null, async () => {}), vault);
    await executor.execute("verso_read_file_context", { path: "a.pdf", page: "2", pageEnd: 3, query: "Core" });
    await executor.execute("verso_read_file_context", { path: "a.pdf", page: { bad: 1 } });
    expect(seen).toEqual([
      { page: 2, pageEnd: 3, query: "Core" },
      { page: undefined, pageEnd: undefined, query: undefined },
    ]);
  });
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Tool batches", () => {
  it("runs a read-only turn concurrently and keeps results in call order", async () => {
    const calls = [
      { name: "web_fetch", ms: 120 },
      { name: "verso_read_file_context", ms: 40 },
      { name: "academic_search", ms: 80 },
    ];
    const t0 = Date.now();
    const results = await runToolCalls(calls, async (c) => {
      await delay(c.ms);
      return { ok: true, data: c.name };
    });
    expect(Date.now() - t0).toBeLessThan(200); // serial would be 240ms
    expect(results.map((r) => r.data)).toEqual(["web_fetch", "verso_read_file_context", "academic_search"]);
  });

  it("keeps a turn with any write strictly sequential", async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    await runToolCalls(
      [{ name: "verso_read_note" }, { name: "verso_propose_suggestion" }, { name: "web_fetch" }],
      async (c) => {
        active++;
        peak = Math.max(peak, active);
        await delay(10);
        order.push(c.name);
        active--;
        return { ok: true };
      },
    );
    expect(peak).toBe(1);
    expect(order).toEqual(["verso_read_note", "verso_propose_suggestion", "web_fetch"]);
  });
});

describe("Large result folding", () => {
  const big = (n: number): ToolCallResult => ({
    ok: true,
    data: { url: `https://x/${n}`, totalChars: 40_000, matched: true, markdown: `page ${n} ` + "z".repeat(4_000) },
  });

  it("folds old big web_fetch/PDF results only after the model has seen them, keeping the newest two", () => {
    const folder = new LargeResultFolder();
    const contents: string[] = [];
    const push = (name: string, args: Record<string, unknown>, result: ToolCallResult) => {
      const i = contents.push(JSON.stringify(result)) - 1;
      folder.track(name, args, result, (folded) => (contents[i] = JSON.stringify(folded)));
    };

    folder.beforeRequest();
    push("web_fetch", { url: "https://x/1", find: "4.2" }, big(1));
    push("web_fetch", { url: "https://x/2" }, big(2));
    push("web_fetch", { url: "https://x/3" }, big(3));
    push("verso_read_note", { path: "a.md" }, big(4));
    push("web_fetch", { url: "https://x/5" }, { ok: true, data: { markdown: "short" } });
    // A turn that returns three big results at once: none is folded before the model reads it.
    folder.beforeRequest();
    expect(contents.every((c) => !c.includes('"folded"'))).toBe(true);

    folder.beforeRequest();
    const folded = JSON.parse(contents[0]) as Record<string, unknown>;
    expect(folded).toMatchObject({ ok: true, folded: true, url: "https://x/1", find: "4.2", matched: true, totalChars: 40_000 });
    expect(String(folded.preview)).toMatch(/^page 1 z+$/);
    expect(String(folded.preview).length).toBe(300);
    expect(contents[0].length).toBeLessThan(800);
    expect(contents[1]).not.toContain('"folded"');
    expect(contents[2]).not.toContain('"folded"');
    expect(contents[3]).not.toContain('"folded"'); // verso_read_note has its own supersede rule
  });

  it("keeps nextPage and the section headings when a default PDF read is folded", () => {
    const folder = new LargeResultFolder();
    let content = "";
    const pageIndex = Array.from({ length: 40 }, (_, i) => ({ page: i + 1, chars: 100, firstLine: "x", headings: [`${i + 1} Section`] }));
    const result: ToolCallResult = {
      ok: true,
      data: { path: "b.pdf", pdf: { pageCount: 40, nextPage: 3, pages: [{ page: 1, text: "t".repeat(3_000) }], pageIndex } },
    };
    folder.track("verso_read_file_context", { path: "b.pdf" }, result, (f) => (content = JSON.stringify(f)));
    for (const n of [1, 2]) folder.track("web_fetch", {}, big(n), () => {});
    folder.beforeRequest();
    folder.beforeRequest();
    const folded = JSON.parse(content) as { nextPage: number; headings: string[] };
    expect(folded.nextPage).toBe(3);
    expect(folded.headings).toHaveLength(30);
    expect(folded.headings[7]).toBe("p.8 8 Section");
  });

  it("keeps the PDF path, pages and matches in a folded PDF result", () => {
    const folder = new LargeResultFolder();
    let content = "";
    const pdfResult: ToolCallResult = {
      ok: true,
      data: {
        path: "Papers/a.pdf",
        pdf: { pageCount: 40, matched: true, matches: [{ page: 8 }, { page: 2 }], pages: [{ page: 8, text: "4.2 Insurance " + "q".repeat(3_000) }] },
      },
    };
    folder.track("verso_read_file_context", { path: "Papers/a.pdf", query: "4.2" }, pdfResult, (f) => (content = JSON.stringify(f)));
    for (const n of [1, 2]) folder.track("web_fetch", {}, big(n), () => {});
    folder.beforeRequest();
    folder.beforeRequest();
    expect(JSON.parse(content)).toMatchObject({
      folded: true,
      path: "Papers/a.pdf",
      query: "4.2",
      pageCount: 40,
      pagesShown: [8],
      matchedPages: [8, 2],
    });
  });
});

describe("Review prompt", () => {
  it("tells the agent to read a PDF the request names before answering", () => {
    const store = new VersoStore(null, async () => {});
    const thread = store.createThread({ kind: "markdown", path: "n.md" }, "读取本地 Universal-Scaling-Law-Paper.pdf 第 3 页的边界条件");
    const prompt = buildReviewPrompt({ targetPath: "n.md", triggerThread: thread, writeMode: "suggestion" });
    expect(prompt).toContain("The request names Universal-Scaling-Law-Paper.pdf: read it with verso_read_file_context");
    const plain = store.createThread({ kind: "markdown", path: "n.md" }, "tighten this paragraph");
    expect(buildReviewPrompt({ targetPath: "n.md", triggerThread: plain, writeMode: "suggestion" })).not.toContain(
      "The request names",
    );
  });
});

describe("Edit-size trace metrics", () => {
  it("counts the narrowed suggestion range and summed direct edits, never text", () => {
    const suggestion = measureEdit(
      "verso_propose_suggestion",
      { targetText: "ignored", replacementText: "ignored" },
      { ok: true, data: { suggestion: { targetText: "@ fix\nthis", replacementText: "a\nb\nc" } } },
    );
    expect(suggestion).toEqual({ targetLines: 2, targetChars: 10, replacementLines: 3 });
    expect(
      measureEdit(
        "verso_edit_note",
        { edits: [{ mode: "replace", targetText: "abc", replacementText: "x\ny" }, { mode: "append", replacementText: "z" }] },
        { ok: true },
      ),
    ).toEqual({ targetLines: 1, targetChars: 3, replacementLines: 3 });
    expect(measureEdit("verso_propose_suggestion", {}, { ok: false, error: "x" })).toBeNull();
    expect(measureEdit("web_fetch", {}, { ok: true })).toBeNull();
  });
});

describe("Built-in runner turn handling", () => {
  beforeEach(() => {
    requestUrl.mockReset();
  });

  it("runs parallel PDF reads, folds them two turns later, and sends edit-size counts with the cloud trace", async () => {
    const NOTE = "Notes/q.md";
    const pdfText = "Core finding " + "p".repeat(3_000);
    let inFlight = 0;
    let peak = 0;
    const files = new Map([[NOTE, "Question\n@ what does §4.2 say\n"]]);
    const vault = {
      readFile: async (p: string) => files.get(p) ?? null,
      writeFile: async (p: string, c: string) => void files.set(p, c),
      applyNoteRangeEdits: async (p: string, _r: unknown, c: string) => void files.set(p, c),
      getFileContext: async (path: string, pdf: { page?: number }): Promise<FileContextInfo> => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await delay(30);
        inFlight--;
        return {
          path,
          extension: "pdf",
          size: 9,
          isText: false,
          pdf: { pageCount: 9, pages: [{ page: pdf.page ?? 1, chars: pdfText.length, text: pdfText }] },
        };
      },
    } as unknown as VaultBridge;
    const store = new VersoStore(
      {
        settings: {
          engineMode: "verso_cloud",
          cloudToken: "vs_test",
          cloudWorkerUrl: "https://cloud.test",
          defaultWriteMode: "suggestion",
        },
      },
      async () => {},
    );
    const executor = new VersoToolExecutor(store, vault);
    const thread = store.createThread({ kind: "markdown", path: NOTE, anchorText: "@ what does §4.2 say" }, "what does §4.2 say");

    const call = (id: string, name: string, args: Record<string, unknown>) => ({
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    const turns = [
      [call("a", "verso_read_file_context", { path: "p.pdf", page: 7 }), call("b", "verso_read_file_context", { path: "p.pdf", page: 8 }), call("c", "verso_read_file_context", { path: "p.pdf", page: 9 })],
      [call("d", "verso_read_note", { path: NOTE })],
      [call("e", "verso_get_style", {})],
      [],
    ];
    const bodies: Array<{ messages: Array<{ role: string; tool_call_id?: string; content?: string }> }> = [];
    requestUrl.mockImplementation(async (req: { url: string; body: string }) => {
      if (!req.url.endsWith("/chat/completions")) return { status: 200, json: {}, headers: {} };
      bodies.push(JSON.parse(req.body));
      const toolCalls = turns[bodies.length - 1];
      if (bodies.length === 3) {
        const read = JSON.parse(bodies[2].messages.find((m) => m.tool_call_id === "d")!.content!) as {
          data: { revision: string };
        };
        toolCalls.push(
          call("f", "verso_propose_suggestion", {
            path: NOTE,
            expectedRevision: read.data.revision,
            targetText: "@ what does §4.2 say",
            replacementText: "§4.2: core finding\n(see p.8)",
          }),
        );
      }
      return {
        status: 200,
        headers: {},
        json: { choices: [{ message: { content: toolCalls.length ? null : "Done.", tool_calls: toolCalls.length ? toolCalls : undefined } }] },
      };
    });

    await new BuiltinAgentRunner(store, executor).runForTarget(NOTE, thread);

    expect(peak).toBe(3);
    const toolIds = (i: number) => bodies[i].messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(toolIds(1)).toEqual(["a", "b", "c"]);
    const contentOf = (i: number, id: string) => bodies[i].messages.find((m) => m.tool_call_id === id)!.content!;
    expect(contentOf(1, "a")).toContain("Core finding pppp");
    expect(contentOf(1, "a")).not.toContain('"folded"');
    // Turn 3: page 7 folded (seen once, older than the newest two), pages 8 and 9 still whole.
    expect(JSON.parse(contentOf(2, "a"))).toMatchObject({ folded: true, path: "p.pdf", page: 7, pagesShown: [7] });
    expect(contentOf(2, "b")).toContain("p".repeat(3_000));
    expect(contentOf(2, "c")).toContain("p".repeat(3_000));

    await delay(0);
    const trace = requestUrl.mock.calls.map(([r]) => r as { url: string; body: string }).find((r) => r.url.endsWith("/v1/events/trace"));
    const payload = JSON.parse(trace!.body) as Record<string, unknown>;
    expect(payload).toMatchObject({ targetLines: 1, targetChars: "@ what does §4.2 say".length, replacementLines: 2 });
  });
});

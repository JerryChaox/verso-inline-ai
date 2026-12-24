import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}

vi.mock("obsidian", async () => {
  const { StateField } = await import("@codemirror/state");
  const editorInfoField = StateField.define<{ file?: { path: string } }>({
    create: () => ({}),
    update: (v) => v,
  });
  class MockTFile {
    path = "";
    name = "";
    basename = "";
    extension = "";
  }
  class MockMarkdownView {
    file: MockTFile | null = null;
    editor: { getValue: () => string } | null = null;
    constructor(file: MockTFile | null, content?: string) {
      this.file = file;
      this.editor = content !== undefined ? { getValue: () => content } : null;
    }
  }
  return {
    Notice: class {},
    Plugin: class {},
    Component: class {
      load() {}
      unload() {}
    },
    MarkdownRenderer: { render: async () => {} },
    MarkdownView: MockMarkdownView,
    TFile: MockTFile,
    normalizePath: (p: string) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
    editorInfoField,
  };
});

import { App, MarkdownFileInfo, MarkdownView, Plugin, TFile, editorInfoField } from "obsidian";
import { computeRevision, findVerbatimRange } from "../src/core/revision";
import { narrowSuggestion, VERSO_TOOL_DEFINITIONS, VersoToolExecutor } from "../src/core/tools";
import type { VaultBridge } from "../src/core/vaultBridge";
import { createVersoInlineExtension } from "../src/editor/inlineExtension";
import { setLocaleOverrideForTest } from "../src/i18n";
import { VersoStore } from "../src/state/store";
import {
  findAssociatedMarkdownIndex,
  type OpenMarkdownCandidate,
  VersoPdfBridge,
} from "../src/triggers/pdfBridge";

setLocaleOverrideForTest("en");

function makeTFile(path: string): TFile {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  const basename = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  return Object.assign(new TFile(), { path, name, basename, extension });
}

function makeMarkdownLeaf(file: TFile, content?: string) {
  const Ctor = MarkdownView as unknown as new (f: TFile, c?: string) => MarkdownView;
  return { view: new Ctor(file, content) };
}

function makeToolEnv(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const vault = {
    readFile: async (p: string) => files.get(p) ?? null,
    writeFile: async (p: string, c: string) => void files.set(p, c),
    applyNoteRangeEdits: async (p: string, _r: unknown, content: string) => void files.set(p, content),
  } as unknown as VaultBridge;
  const store = new VersoStore({ settings: { defaultWriteMode: "suggestion" } }, async () => {});
  const executor = new VersoToolExecutor(store, vault);
  return { files, store, executor };
}

describe("PDF target Markdown note resolution (Bug 1)", () => {
  const pdf = {
    path: "0-Inbox/附件/英语学习.pdf",
    name: "英语学习.pdf",
    basename: "英语学习",
  };

  it("ignores unrelated open Markdown tabs and returns -1 so a companion note is used", () => {
    const candidates: OpenMarkdownCandidate[] = [
      {
        path: "3-Resources/Entertain·娱乐/游戏/雀食好玩.md",
        basename: "雀食好玩",
        resolvedLinks: ["3-Resources/Entertain·娱乐/游戏/Steam清单.md"],
        cachedLinks: ["Steam清单"],
        content: "# 雀食好玩\n\n一款动作肉鸽游戏。",
      },
    ];
    expect(findAssociatedMarkdownIndex(pdf, candidates)).toBe(-1);
  });

  it("reuses an open Markdown note that links to the PDF via resolvedLinks, cachedLinks, or live content", () => {
    const viaResolved: OpenMarkdownCandidate[] = [
      { path: "3-Resources/游戏/雀食好玩.md", basename: "雀食好玩" },
      {
        path: "Study/Reading Log.md",
        basename: "Reading Log",
        resolvedLinks: ["0-Inbox/附件/英语学习.pdf"],
      },
    ];
    expect(findAssociatedMarkdownIndex(pdf, viaResolved)).toBe(1);

    const viaEmbed: OpenMarkdownCandidate[] = [
      { path: "3-Resources/游戏/雀食好玩.md", basename: "雀食好玩" },
      {
        path: "Study/Embed Note.md",
        basename: "Embed Note",
        cachedLinks: ["0-Inbox/附件/英语学习.pdf#page=2"],
      },
    ];
    expect(findAssociatedMarkdownIndex(pdf, viaEmbed)).toBe(1);

    const viaLiveContent: OpenMarkdownCandidate[] = [
      {
        path: "Study/Fresh Note.md",
        basename: "Fresh Note",
        content: "Source: [[英语学习.pdf#page=1]]",
      },
    ];
    expect(findAssociatedMarkdownIndex(pdf, viaLiveContent)).toBe(0);
  });

  it("prefers an explicitly linked open note over a basename-matched companion note", () => {
    const candidates: OpenMarkdownCandidate[] = [
      { path: "_ai/pdf-notes/英语学习 - Notes.md", basename: "英语学习 - Notes" },
      {
        path: "Projects/English Review.md",
        basename: "English Review",
        resolvedLinks: ["0-Inbox/附件/英语学习.pdf"],
      },
    ];
    expect(findAssociatedMarkdownIndex(pdf, candidates)).toBe(1);
  });

  it("reuses an open companion note matching the PDF basename when no leaf links to it yet", () => {
    expect(
      findAssociatedMarkdownIndex(pdf, [
        { path: "3-Resources/游戏/雀食好玩.md", basename: "雀食好玩" },
        { path: "_ai/pdf-notes/英语学习 - Notes.md", basename: "英语学习 - Notes" },
      ]),
    ).toBe(1);

    expect(
      findAssociatedMarkdownIndex(pdf, [
        { path: "Notes/英语学习 — Notes.md", basename: "英语学习 — Notes" },
      ]),
    ).toBe(0);

    expect(
      findAssociatedMarkdownIndex(pdf, [{ path: "Notes/英语学习.md", basename: "英语学习" }]),
    ).toBe(0);

    // Prefix collision without companion separator must NOT match
    expect(
      findAssociatedMarkdownIndex(
        { path: "Papers/AI.pdf", name: "AI.pdf", basename: "AI" },
        [{ path: "Notes/Airdrop.md", basename: "Airdrop" }],
      ),
    ).toBe(-1);
  });

  it("does not false-match a short link or partial path that metadataCache resolved to a different PDF", () => {
    const candidates: OpenMarkdownCandidate[] = [
      {
        path: "Other/Notes.md",
        basename: "Notes",
        resolvedLinks: ["Archive/英语学习.pdf"],
        cachedLinks: ["英语学习.pdf"],
      },
    ];
    expect(findAssociatedMarkdownIndex(pdf, candidates)).toBe(-1);

    const activeSubPdf = {
      path: "Active/sub/paper.pdf",
      name: "paper.pdf",
      basename: "paper",
    };
    const partialPathCandidates: OpenMarkdownCandidate[] = [
      {
        path: "Review/Notes.md",
        basename: "Notes",
        resolvedLinks: ["Archive/sub/paper.pdf"],
        cachedLinks: ["sub/paper.pdf#page=2"],
      },
    ];
    expect(findAssociatedMarkdownIndex(activeSubPdf, partialPathCandidates)).toBe(-1);
  });

  it("matches angle-bracket Markdown links with #subpath and relative ./ or ../ links in live content", () => {
    const spacedPdf = {
      path: "0-Inbox/附件/English Study.pdf",
      name: "English Study.pdf",
      basename: "English Study",
    };
    expect(
      findAssociatedMarkdownIndex(spacedPdf, [
        {
          path: "Study/Reading.md",
          basename: "Reading",
          content: "See [PDF](<0-Inbox/附件/English Study.pdf#page=3>)",
        },
      ]),
    ).toBe(0);

    // Relative ../ link resolved against the open note's directory
    expect(
      findAssociatedMarkdownIndex(pdf, [
        {
          path: "0-Inbox/Notes/Study.md",
          basename: "Study",
          content: "Ref: [PDF](../附件/英语学习.pdf#page=1)",
        },
      ]),
    ).toBe(0);

    // Relative ./ link in same directory matches, while ./ in a different directory does not
    expect(
      findAssociatedMarkdownIndex(pdf, [
        {
          path: "0-Inbox/附件/Scratch.md",
          basename: "Scratch",
          content: "Ref: [PDF](./英语学习.pdf)",
        },
      ]),
    ).toBe(0);
    expect(
      findAssociatedMarkdownIndex(pdf, [
        {
          path: "Other/Scratch.md",
          basename: "Scratch",
          content: "Ref: [PDF](./英语学习.pdf)",
        },
      ]),
    ).toBe(-1);
  });

  it("falls back to ensureCompanionNote in VersoPdfBridge.resolveTargetMarkdownNote when only unrelated tabs are open", async () => {
    const pdfFile = makeTFile("0-Inbox/附件/英语学习.pdf");
    const gameFile = makeTFile("3-Resources/Entertain·娱乐/游戏/雀食好玩.md");
    const gameLeaf = makeMarkdownLeaf(gameFile, "# 雀食好玩\n");

    const app = {
      workspace: { getLeavesOfType: () => [gameLeaf] },
      metadataCache: {
        resolvedLinks: { [gameFile.path]: {} },
        getFileCache: () => ({ links: [], embeds: [] }),
      },
    } as unknown as App;

    const ensureCompanionNote = vi.fn(async () => "_ai/pdf-notes/英语学习 - Notes.md");
    const bridge = new VersoPdfBridge(
      {} as Plugin,
      app,
      new VersoStore(null, async () => {}),
      { ensureCompanionNote, onAskAiFromPdf: () => {} },
    );

    const resolved = await bridge.resolveTargetMarkdownNote(pdfFile);
    expect(resolved).toEqual({ path: "_ai/pdf-notes/英语学习 - Notes.md", leaf: null });
    expect(ensureCompanionNote).toHaveBeenCalledWith("0-Inbox/附件/英语学习.pdf", "英语学习 — Notes");
  });

  it("reuses the linked open leaf in VersoPdfBridge.resolveTargetMarkdownNote without creating a companion note", async () => {
    const pdfFile = makeTFile("0-Inbox/附件/英语学习.pdf");
    const gameFile = makeTFile("3-Resources/Entertain·娱乐/游戏/雀食好玩.md");
    const linkedFile = makeTFile("Notes/English Study.md");
    const gameLeaf = makeMarkdownLeaf(gameFile, "# 雀食好玩\n");
    const linkedLeaf = makeMarkdownLeaf(
      linkedFile,
      "# English\n\n[[0-Inbox/附件/英语学习.pdf#page=1]]\n",
    );

    const app = {
      workspace: { getLeavesOfType: () => [gameLeaf, linkedLeaf] },
      metadataCache: {
        resolvedLinks: {
          [gameFile.path]: {},
          [linkedFile.path]: { [pdfFile.path]: 1 },
        },
        getFileCache: () => ({ links: [], embeds: [] }),
      },
    } as unknown as App;

    const ensureCompanionNote = vi.fn(async () => "_ai/pdf-notes/英语学习 - Notes.md");
    const bridge = new VersoPdfBridge(
      {} as Plugin,
      app,
      new VersoStore(null, async () => {}),
      { ensureCompanionNote, onAskAiFromPdf: () => {} },
    );

    const resolved = await bridge.resolveTargetMarkdownNote(pdfFile);
    expect(resolved).toEqual({ path: linkedFile.path, leaf: linkedLeaf });
    expect(ensureCompanionNote).not.toHaveBeenCalled();
  });
});

describe("CRLF tolerance & append mode on verso_propose_suggestion (Bug 2)", () => {
  it("exposes optional mode enum and optional targetText in verso_propose_suggestion schema", () => {
    const def = VERSO_TOOL_DEFINITIONS.find((t) => t.name === "verso_propose_suggestion");
    expect(def).toBeDefined();
    expect(def!.inputSchema.properties.mode?.enum).toEqual(["replace", "append"]);
    expect(def!.inputSchema.required).toEqual(["path", "expectedRevision", "replacementText"]);
    expect(def!.description).toContain('mode="append"');
  });

  it("matches LF targetText verbatim against Windows CRLF files and preserves CRLF on accept", async () => {
    const path = "WinNote.md";
    const original = "# Heading\r\n\r\nLine one.\r\nLine two.\r\n\r\nClosing line.\r\n";
    const { files, executor } = makeToolEnv({ [path]: original });
    const rev = computeRevision(original);

    const proposeRes = await executor.execute("verso_propose_suggestion", {
      path,
      expectedRevision: rev,
      targetText: "Line one.\nLine two.",
      replacementText: "Line 1 updated.\nLine 2 updated.",
      rationale: "Tightened wording",
    });
    expect(proposeRes.ok).toBe(true);
    const suggestion = (proposeRes.data as { suggestion: { id: string; targetText: string; replacementText: string } })
      .suggestion;

    // Stored targetText must be verbatim in the CRLF file, and replacementText preserves CRLF
    expect(original.includes(suggestion.targetText)).toBe(true);
    expect(suggestion.targetText).toBe("Line one.\r\nLine two.");
    expect(suggestion.replacementText).toBe("Line 1 updated.\r\nLine 2 updated.");

    // Also verify CM6 (which always normalizes docs to LF) can still locate a CRLF targetText
    const cm6Doc = original.replace(/\r\n/g, "\n");
    const cm6Match = findVerbatimRange(cm6Doc, suggestion.targetText);
    expect(cm6Match).not.toBeNull();
    expect(cm6Doc.slice(cm6Match!.from, cm6Match!.to)).toBe("Line one.\nLine two.");

    const acceptRes = await executor.reviewSuggestion(suggestion.id, "accept");
    expect(acceptRes.ok).toBe(true);
    expect(files.get(path)).toBe(
      "# Heading\r\n\r\nLine 1 updated.\r\nLine 2 updated.\r\n\r\nClosing line.\r\n",
    );
  });

  it("never splits CRLF pairs on LF-prefixed or CR-suffixed targets", async () => {
    const path = "SplitGuard.md";
    const original = "Line one.\r\nLine two.\r\n";

    // LF-prefixed target must map to the full "\r\nLine two." token rather than splitting \r|\n
    const lfPrefixed = findVerbatimRange(original, "\nLine two.");
    expect(lfPrefixed).toEqual({ from: 9, to: 20 });
    expect(original.slice(lfPrefixed!.from, lfPrefixed!.to)).toBe("\r\nLine two.");

    // CR-suffixed target that would split a \r\n pair must be rejected
    expect(findVerbatimRange(original, "Line one.\r")).toBeNull();

    // Propose + accept with LF-prefixed target must keep clean \r\n with zero \r\r\n or lone \r
    const { files, executor } = makeToolEnv({ [path]: original });
    const rev = computeRevision(original);
    const proposeRes = await executor.execute("verso_propose_suggestion", {
      path,
      expectedRevision: rev,
      targetText: "\nLine two.",
      replacementText: "\nNew two.",
    });
    expect(proposeRes.ok).toBe(true);
    const sugId = (proposeRes.data as { suggestion: { id: string } }).suggestion.id;
    const acceptRes = await executor.reviewSuggestion(sugId, "accept");
    expect(acceptRes.ok).toBe(true);
    const updated = files.get(path)!;
    expect(updated).toBe("Line one.\r\nNew two.\r\n");
    expect(updated).not.toContain("\r\r\n");
    expect(updated.replace(/\r\n/g, "")).not.toContain("\r");

    // Removing the newline via LF-prefixed target also must not leave a lone \r behind
    const joinEnv = makeToolEnv({ [path]: original });
    const joinPropose = await joinEnv.executor.execute("verso_propose_suggestion", {
      path,
      expectedRevision: rev,
      targetText: "\nLine two.",
      replacementText: " Line two.",
    });
    expect(joinPropose.ok).toBe(true);
    const joinId = (joinPropose.data as { suggestion: { id: string } }).suggestion.id;
    expect((await joinEnv.executor.reviewSuggestion(joinId, "accept")).ok).toBe(true);
    const joined = joinEnv.files.get(path)!;
    expect(joined).toBe("Line one. Line two.\r\n");
    expect(joined.replace(/\r\n/g, "")).not.toContain("\r");
  });

  it("narrowSuggestion drops unchanged neighbor lines cleanly on Windows CRLF without leaving stray CR", () => {
    const crlfNote = "Header\r\n@ fix this\r\nKeep me.\r\n";
    expect(
      narrowSuggestion(crlfNote, "@ fix this\r\nKeep me.", "Fixed line.\r\nKeep me."),
    ).toEqual({ targetText: "@ fix this", replacementText: "Fixed line." });
  });

  it("supports mode='append' on multi-line LF and CRLF notes without duplicating or corrupting existing lines", async () => {
    const mapBlock = '```verso-map\n{"title":"Map","nodes":[],"edges":[]}\n```';

    // 1. Multi-line LF note
    const lfPath = "LfNote.md";
    const lfInitial = "# Notes\n\nFirst paragraph.\nSecond line.\n";
    const lfEnv = makeToolEnv({ [lfPath]: lfInitial });
    const lfRev = computeRevision(lfInitial);

    const lfPropose = await lfEnv.executor.execute("verso_propose_suggestion", {
      path: lfPath,
      expectedRevision: lfRev,
      mode: "append",
      replacementText: mapBlock,
      rationale: "Added interactive map",
    });
    expect(lfPropose.ok).toBe(true);
    const lfSug = (lfPropose.data as { suggestion: { id: string; mode?: string; expandOriginal?: boolean } })
      .suggestion;
    expect(lfSug.mode).toBe("append");
    expect(lfSug.expandOriginal).toBe(false);

    const lfAccept = await lfEnv.executor.reviewSuggestion(lfSug.id, "accept");
    expect(lfAccept.ok).toBe(true);
    expect(lfEnv.files.get(lfPath)).toBe(`# Notes\n\nFirst paragraph.\nSecond line.\n\n${mapBlock}`);

    // 2. Multi-line CRLF note (even with repeated trailing line like '---')
    const crlfPath = "CrlfNote.md";
    const crlfInitial = "# Notes\r\n\r\n---\r\n\r\nBody line.\r\n---\r\n";
    const crlfEnv = makeToolEnv({ [crlfPath]: crlfInitial });
    const crlfRev = computeRevision(crlfInitial);

    const crlfPropose = await crlfEnv.executor.execute("verso_propose_suggestion", {
      path: crlfPath,
      expectedRevision: crlfRev,
      mode: "append",
      replacementText: `\n\n${mapBlock}`,
      rationale: "Added interactive map",
    });
    expect(crlfPropose.ok).toBe(true);
    const crlfSug = (crlfPropose.data as { suggestion: { id: string; replacementText: string } }).suggestion;
    expect(crlfSug.replacementText).toBe(mapBlock.replace(/\n/g, "\r\n"));

    const crlfAccept = await crlfEnv.executor.reviewSuggestion(crlfSug.id, "accept");
    expect(crlfAccept.ok).toBe(true);
    expect(crlfEnv.files.get(crlfPath)).toBe(
      `# Notes\r\n\r\n---\r\n\r\nBody line.\r\n---\r\n\r\n${mapBlock.replace(/\n/g, "\r\n")}`,
    );
  });

  it("supports mode='append' on empty notes, whitespace-only notes, and fresh companion scaffolds", async () => {
    const mapBlock = '```verso-map\n{"title":"Fresh","nodes":[],"edges":[]}\n```';

    // Empty note
    const emptyEnv = makeToolEnv({ "Empty.md": "" });
    const emptyProp = await emptyEnv.executor.execute("verso_propose_suggestion", {
      path: "Empty.md",
      expectedRevision: computeRevision(""),
      mode: "append",
      replacementText: mapBlock,
    });
    expect(emptyProp.ok).toBe(true);
    const emptyId = (emptyProp.data as { suggestion: { id: string } }).suggestion.id;
    expect((await emptyEnv.executor.reviewSuggestion(emptyId, "accept")).ok).toBe(true);
    expect(emptyEnv.files.get("Empty.md")).toBe(mapBlock);

    // Whitespace-only note
    const wsEnv = makeToolEnv({ "Ws.md": "   \n\n  " });
    const wsProp = await wsEnv.executor.execute("verso_propose_suggestion", {
      path: "Ws.md",
      expectedRevision: computeRevision("   \n\n  "),
      mode: "append",
      replacementText: mapBlock,
    });
    expect(wsProp.ok).toBe(true);
    const wsId = (wsProp.data as { suggestion: { id: string } }).suggestion.id;
    expect((await wsEnv.executor.reviewSuggestion(wsId, "accept")).ok).toBe(true);
    expect(wsEnv.files.get("Ws.md")).toBe(mapBlock);

    // Fresh companion scaffold (already ends with \n\n)
    const scaffold = "# 英语学习 — Notes\n\nSource: [[0-Inbox/附件/英语学习.pdf]]\n\n";
    const compEnv = makeToolEnv({ "_ai/pdf-notes/英语学习 - Notes.md": scaffold });
    const compProp = await compEnv.executor.execute("verso_propose_suggestion", {
      path: "_ai/pdf-notes/英语学习 - Notes.md",
      expectedRevision: computeRevision(scaffold),
      mode: "append",
      replacementText: mapBlock,
    });
    expect(compProp.ok).toBe(true);
    const compId = (compProp.data as { suggestion: { id: string } }).suggestion.id;
    expect((await compEnv.executor.reviewSuggestion(compId, "accept")).ok).toBe(true);
    expect(compEnv.files.get("_ai/pdf-notes/英语学习 - Notes.md")).toBe(`${scaffold}${mapBlock}`);
  });

  it("keeps existing replace mode validation unchanged when targetText is missing or not found", async () => {
    const path = "Replace.md";
    const original = "# Title\n\nSome text.\n";
    const { executor } = makeToolEnv({ [path]: original });
    const rev = computeRevision(original);

    const missing = await executor.execute("verso_propose_suggestion", {
      path,
      expectedRevision: rev,
      replacementText: "Updated.",
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("targetText not found verbatim");

    const invalid = await executor.execute("verso_propose_suggestion", {
      path,
      expectedRevision: rev,
      mode: "replace",
      targetText: "Nonexistent line",
      replacementText: "Updated.",
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("targetText not found verbatim");
  });

  it("builds valid CM6 decorations for append suggestions (including empty docs) and CRLF replace suggestions", () => {
    const store = new VersoStore(null, async () => {});
    const notePath = "EmptyOrCrlf.md";
    store.createSuggestion({
      notePath,
      mode: "append",
      targetText: "",
      replacementText: "```verso-map\n{}\n```",
      rationale: "Appended map",
      expandOriginal: false,
    });

    const ext = createVersoInlineExtension({} as App, store, {
      onSubmitDirective: () => {},
      onReplyThread: () => {},
      onResolveThread: () => {},
      onFeedbackForError: () => {},
      onReviewSuggestion: () => {},
    });

    const emptyState = EditorState.create({
      doc: "",
      extensions: [editorInfoField.init(() => ({ file: makeTFile(notePath) }) as unknown as MarkdownFileInfo), ext],
    });
    const decoSources = emptyState.facet(EditorView.decorations);
    expect(decoSources.length).toBeGreaterThan(0);
    const decoSet = typeof decoSources[0] === "function" ? decoSources[0]({} as EditorView) : decoSources[0];
    expect(decoSet.size).toBe(1);

    // Now test a CRLF multi-line replace suggestion rendered in a CM6 (LF) document
    const store2 = new VersoStore(null, async () => {});
    store2.createSuggestion({
      notePath: "CrlfView.md",
      targetText: "Line 1\r\nLine 2",
      replacementText: "New 1\r\nNew 2",
    });
    const ext2 = createVersoInlineExtension({} as App, store2, {
      onSubmitDirective: () => {},
      onReplyThread: () => {},
      onResolveThread: () => {},
      onFeedbackForError: () => {},
      onReviewSuggestion: () => {},
    });
    const lfState = EditorState.create({
      doc: "# Header\nLine 1\nLine 2\nFooter",
      extensions: [editorInfoField.init(() => ({ file: makeTFile("CrlfView.md") }) as unknown as MarkdownFileInfo), ext2],
    });
    const decoSources2 = lfState.facet(EditorView.decorations);
    const decoSet2 =
      typeof decoSources2[0] === "function" ? decoSources2[0]({} as EditorView) : decoSources2[0];
    expect(decoSet2.size).toBe(1);
  });
});

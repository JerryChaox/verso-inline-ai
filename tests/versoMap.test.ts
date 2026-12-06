import { describe, expect, it } from "vitest";
import { BUILTIN_SYSTEM_PROMPT, buildReviewPrompt } from "../src/core/prompt";
import { VersoToolExecutor } from "../src/core/tools";
import {
  inferAnchorKind,
  layoutVersoMap,
  normalizeAnchorRanges,
  parseVersoMapSource,
  pickCompanionLeaf,
} from "../src/core/versoMap";
import { VersoStore } from "../src/state/store";

describe("versoMap parser & layered layout", () => {
  it("parses valid JSON spec and lays out nodes + skip edges", () => {
    const raw = JSON.stringify({
      title: "Qwen4 Core Pipeline",
      nodes: [
        {
          id: "emb",
          label: "Token Embedding",
          sublabel: "248K x 2048",
          tone: "rose",
          anchors: [{ file: "qwen4.py", ranges: [[509, 509], [521, 521]] }],
        },
        { id: "delta", label: "DeltaLayer", tone: "slate" },
        { id: "add", label: "+", shape: "circle", tone: "amber" },
        { id: "head", label: "LM Head", sublabel: "2048 -> 248K", shape: "trapezoid", tone: "teal" },
      ],
      edges: [
        { from: "emb", to: "delta" },
        { from: "delta", to: "add" },
        { from: "emb", to: "add", label: "residual" },
        { from: "add", to: "head" },
      ],
    });

    const parsed = parseVersoMapSource(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const layout = layoutVersoMap(parsed.spec);
    expect(layout.nodes).toHaveLength(4);
    expect(layout.edges).toHaveLength(4);

    const residual = layout.edges.find((e) => e.label === "residual");
    expect(residual?.isSkip).toBe(true);
    expect(layout.width).toBeGreaterThan(360);
    expect(layout.height).toBeGreaterThan(200);
  });

  it("infers anchor kind and normalizes multi-range highlights", () => {
    expect(inferAnchorKind({ file: "paper.pdf", page: 4 })).toBe("pdf");
    expect(inferAnchorKind({ file: "model.py", lines: [10, 20] })).toBe("code");
    expect(inferAnchorKind({ file: "Reading Notes/Deep Work.md", lines: [3, 6] })).toBe("note");

    const ranges = normalizeAnchorRanges({
      file: "model.py",
      ranges: [[510, 510], [531, 531]],
    });
    expect(ranges).toEqual([[510, 510], [531, 531]]);
  });

  it("returns friendly errors on malformed JSON", () => {
    const bad = parseVersoMapSource("{ not json");
    expect(bad.ok).toBe(false);
  });
});

describe("verso-map prompt & verso_read_note line grounding", () => {
  it("guides built-in and review prompts to emit grounded verso-map diagrams", () => {
    expect(BUILTIN_SYSTEM_PROMPT).toContain("```verso-map");
    expect(BUILTIN_SYSTEM_PROMPT).toContain("sectionLines");

    const prompt = buildReviewPrompt({
      targetPath: "Paper Study.md",
      writeMode: "suggestion",
      triggerThread: {
        id: "cmt_1",
        target: { kind: "markdown", path: "Paper Study.md", anchorText: "@map this paper" },
        messages: [{ id: "m1", author: "human", text: "map this paper", createdAt: Date.now() }],
        status: "open",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    expect(prompt).toContain("```verso-map");
  });

  it("returns lineCount, sectionLines, and linkedPdfs from verso_read_note", async () => {
    const store = new VersoStore(null, async () => {});
    const noteContent = [
      "# Scaling Law Notes",
      "Source: [[Universal-Scaling-Law-Paper.pdf#page=1|PDF p.1]]",
      "",
      "## 1. Core Claim",
      "- Predicts 10,000x compute.",
      "",
      "## 2. Boundary Conditions",
      "- MoE < 4%",
      "- > 4 Epochs",
    ].join("\n");

    const fakeVault = {
      readFile: async (p: string) => (p === "Notes.md" ? noteContent : null),
      writeFile: async () => {},
      exists: async () => true,
      listMarkdownPaths: () => ["Notes.md"],
      searchVault: async () => [],
      writeBinary: async () => {},
      applyNoteRangeEdits: async () => {},
      getFileContext: async () => null,
      refreshCanvasIfOpen: async () => {},
    };
    const executor = new VersoToolExecutor(store, fakeVault);
    const res = await executor.execute("verso_read_note", { path: "Notes.md" });
    expect(res.ok).toBe(true);
    const data = res.data as {
      lineCount: number;
      sectionLines: Array<{ line: number; endLine: number; title: string }>;
      linkedPdfs: string[];
    };
    expect(data.lineCount).toBe(9);
    expect(data.sectionLines).toEqual([
      { line: 1, endLine: 3, title: "Scaling Law Notes" },
      { line: 4, endLine: 6, title: "1. Core Claim" },
      { line: 7, endLine: 9, title: "2. Boundary Conditions" },
    ]);
    expect(data.linkedPdfs).toEqual(["Universal-Scaling-Law-Paper.pdf"]);
  });
});

describe("verso-map companion pane", () => {
  it("never reuses a hidden sibling tab of the map; prefers a visible pane in another group", () => {
    type Leaf = { id: string; parent: object };
    const left = {}, right = {};
    const map: Leaf = { id: "map", parent: left };
    const siblingTab: Leaf = { id: "sibling", parent: left };
    const hiddenRight: Leaf = { id: "hiddenRight", parent: right };
    const shownRight: Leaf = { id: "shownRight", parent: right };
    const shown = new Set(["map", "shownRight"]);
    const isShown = (l: Leaf) => shown.has(l.id);

    expect(pickCompanionLeaf([map, siblingTab], map, isShown)).toBeNull();
    expect(pickCompanionLeaf([map, siblingTab, hiddenRight, shownRight], map, isShown)?.id).toBe("shownRight");
    expect(pickCompanionLeaf([map, siblingTab, hiddenRight], map, isShown)?.id).toBe("hiddenRight");
  });
});

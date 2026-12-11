import { describe, expect, it } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}
import { buildReviewPrompt } from "../src/core/prompt";
import { narrowSuggestion, VersoToolExecutor } from "../src/core/tools";
import type { VaultBridge } from "../src/core/vaultBridge";
import { selectThreadDecorations } from "../src/editor/inlineDetection";
import { setLocaleOverrideForTest } from "../src/i18n";
import { VersoStore } from "../src/state/store";
import type { CommentThread, WriteMode } from "../src/types";

setLocaleOverrideForTest("en");

const NOTE = "Draft.md";
const SENTENCE = "Verso keeps notes local and is very very useful.";

function setup(defaultWriteMode: WriteMode) {
  const files = new Map([[NOTE, `# Draft\n\n${SENTENCE}\n`]]);
  const vault = {
    readFile: async (p: string) => files.get(p) ?? null,
    writeFile: async (p: string, c: string) => void files.set(p, c),
    applyNoteRangeEdits: async (p: string, _r: unknown, content: string) => void files.set(p, content),
  } as unknown as VaultBridge;
  const store = new VersoStore({ settings: { defaultWriteMode } }, async () => {});
  return { files, store, executor: new VersoToolExecutor(store, vault) };
}

async function propose(executor: VersoToolExecutor): Promise<string> {
  const read = await executor.execute("verso_read_note", { path: NOTE });
  const revision = (read.data as { revision: string }).revision;
  const res = await executor.execute("verso_propose_suggestion", {
    path: NOTE,
    expectedRevision: revision,
    targetText: SENTENCE,
    replacementText: "Verso keeps notes local.",
  });
  return (res.data as { suggestion: { id: string } }).suggestion.id;
}

describe("Suggestion review belongs to the human", () => {
  it("hides verso_review_suggestion from agents and refuses agent self-approval in suggestion mode", async () => {
    const { store, executor, files } = setup("suggestion");
    const names = (tools: Array<{ name: string }>) => tools.map((t) => t.name);
    expect(names(executor.getDefinitions(true))).not.toContain("verso_review_suggestion");
    expect(names(executor.getDefinitions(false, true))).not.toContain("verso_review_suggestion");

    const id = await propose(executor);
    const res = await executor.execute("verso_review_suggestion", { suggestionId: id, decision: "accept" });

    expect(res.ok).toBe(false);
    expect(res.error).toContain("only the human can Accept/Reject");
    expect(store.getSuggestion(id)!.status).toBe("pending");
    expect(files.get(NOTE)).toContain(SENTENCE);

    // The editor's Accept button calls reviewSuggestion directly and still works.
    expect((await executor.reviewSuggestion(id, "accept")).ok).toBe(true);
    expect(store.getSuggestion(id)!.status).toBe("accepted");
  });

  it("keeps agent review available in direct mode and tells agents the rule per mode", async () => {
    const { executor } = setup("direct");
    expect(executor.getDefinitions(true).map((t) => t.name)).toContain("verso_review_suggestion");

    const thread = {
      id: "cmt_1",
      target: { kind: "markdown", path: NOTE, anchorText: "@ tighten" },
      status: "working",
      messages: [{ id: "m", author: "human", text: "tighten", createdAt: 1 }],
      createdAt: 1,
      updatedAt: 1,
    } as CommentThread;
    const prompt = (writeMode: WriteMode) => buildReviewPrompt({ targetPath: NOTE, triggerThread: thread, writeMode });
    expect(prompt("suggestion")).toContain("never accept or reject pending suggestions yourself");
    expect(prompt("direct")).toContain("accept or reject if requested with verso_review_suggestion");
  });
});

describe("Restart recovery", () => {
  it("turns persisted working threads into retryable failures instead of a stuck Working pill", () => {
    const anchor = "@ summarize this";
    const working: CommentThread = {
      id: "cmt_stuck",
      target: { kind: "markdown", path: NOTE, anchorText: anchor },
      status: "working",
      progressLabel: "Reading note…",
      messages: [{ id: "m", author: "human", text: "summarize this", createdAt: 1 }],
      createdAt: 1,
      updatedAt: 1,
    };
    const store = new VersoStore({ threads: [working] }, async () => {});

    const recovered = store.getThread("cmt_stuck")!;
    expect(recovered.status).toBe("open");
    expect(recovered.progressLabel).toBeUndefined();
    expect(recovered.lastError).toContain("Obsidian restarted");

    // Nothing on the line is "working" any more, so Enter is not blocked and the pill is an error.
    expect(store.getThreadsForPath(NOTE).some((th) => th.status === "working")).toBe(false);
    const picked = selectThreadDecorations(store.getThreadsForPath(NOTE), `${anchor}\n`, []);
    expect(picked.map((p) => p.kind)).toEqual(["error"]);
  });
});

describe("Suggestion range", () => {
  const note = "# Paper\n\n@找 Lambregts 2021 的 DOI\n\n本文拟直接操纵两个选择下最终自付损失概率的信息。\n\n## 方法\n";

  it("drops unchanged neighbor paragraphs the model wrapped around its answer", () => {
    expect(
      narrowSuggestion(
        note,
        "@找 Lambregts 2021 的 DOI\n\n本文拟直接操纵两个选择下最终自付损失概率的信息。",
        "DOI: 10.1007/s11166-021-09364-7\n\n本文拟直接操纵两个选择下最终自付损失概率的信息。",
      ),
    ).toEqual({ targetText: "@找 Lambregts 2021 的 DOI", replacementText: "DOI: 10.1007/s11166-021-09364-7" });
  });

  it("drops a copy of the next paragraph appended to the answer, so Accept cannot duplicate it", () => {
    expect(
      narrowSuggestion(
        note,
        "@找 Lambregts 2021 的 DOI",
        "DOI: 10.1007/s11166-021-09364-7\n\n本文拟直接操纵两个选择下最终自付损失概率的信息。",
      ),
    ).toEqual({ targetText: "@找 Lambregts 2021 的 DOI", replacementText: "DOI: 10.1007/s11166-021-09364-7" });
  });

  it("keeps the model's range when the narrowed text would match earlier in the note", () => {
    // Narrowing "- [ ] todo\nB" to "- [ ] todo" would make Accept rewrite the first checklist item instead.
    const repeated = "- [ ] todo\nA\n\n- [ ] todo\nB\n";
    expect(narrowSuggestion(repeated, "- [ ] todo\nB", "- [x] todo\nB")).toEqual({
      targetText: "- [ ] todo\nB",
      replacementText: "- [x] todo\nB",
    });
  });
});

describe("Diff card original", () => {
  it("opens the original only when the suggestion rewrites more than the @ directive", async () => {
    const note = "# Draft\n\nIntro line.\nSky is green. @fix the colour\n";
    const files = new Map([["N.md", note]]);
    const vault = { readFile: async (p: string) => files.get(p) ?? null } as unknown as VaultBridge;
    const store = new VersoStore({ settings: {} }, async () => {});
    const executor = new VersoToolExecutor(store, vault);
    const thread = store.createThread({ kind: "markdown", path: "N.md", anchorText: "Sky is green. @fix the colour" }, "fix the colour");
    const propose = async (targetText: string, replacementText: string) => {
      const res = await executor.execute("verso_propose_suggestion", {
        path: "N.md", expectedRevision: "", targetText, replacementText, commentId: thread.id,
      });
      return (res.data as { suggestion: { expandOriginal?: boolean } }).suggestion.expandOriginal;
    };
    // Inside the anchor line (the directive alone, or the whole line it sits on): stays collapsed.
    expect(await propose("@fix the colour", "")).toBe(false);
    expect(await propose("Sky is green. @fix the colour", "Sky is blue.")).toBe(false);
    expect(await propose("Intro line.\nSky is green. @fix the colour", "Intro.\nSky is blue.")).toBe(true);
  });
});

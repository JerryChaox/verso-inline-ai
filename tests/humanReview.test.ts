import { describe, expect, it } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}
import { buildReviewPrompt } from "../src/core/prompt";
import { VersoToolExecutor } from "../src/core/tools";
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

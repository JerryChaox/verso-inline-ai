import { describe, expect, it } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}
import { buildFeedbackPayload, describeEngineForFeedback, redactErrorForFeedback } from "../src/core/feedback";
import { VersoStore } from "../src/state/store";
import type { PendingSuggestion } from "../src/types";

describe("One-time feedback hint", () => {
  it("fires once on the third local win, counts an accepted diff once, and persists only locally", async () => {
    const saved: unknown[] = [];
    const store = new VersoStore(null, async (data) => void saved.push(structuredClone(data.settings)));
    let prompts = 0;
    store.setFeedbackPromptHandler(() => prompts++);

    // A thread whose diff is still pending does not count when the agent resolves it.
    const withDiff = store.createThread({ kind: "markdown", path: "a.md" }, "tighten");
    store.suggestions.push({ id: "sug_1", commentId: withDiff.id, status: "pending" } as PendingSuggestion);
    store.appendAiReply(withDiff.id, "proposed", true);
    expect(store.settings.completedSuccessCount).toBe(0);

    store.setSuggestionStatus("sug_1", "accepted");
    store.setSuggestionStatus("sug_1", "accepted");
    expect(store.settings.completedSuccessCount).toBe(1);

    for (const text of ["answer", "done"]) {
      const th = store.createThread({ kind: "markdown", path: "a.md" }, text);
      store.appendAiReply(th.id, text, true);
    }
    expect(store.settings.completedSuccessCount).toBe(3);
    expect(store.settings.feedbackPromptShown).toBe(true);
    expect(prompts).toBe(1);

    const more = store.createThread({ kind: "markdown", path: "a.md" }, "more");
    store.appendAiReply(more.id, "more", true);
    expect(prompts).toBe(1);

    await store.flushSave();
    expect(saved.at(-1)).toMatchObject({ completedSuccessCount: 4, feedbackPromptShown: true });
    const reloaded = new VersoStore({ settings: saved.at(-1) as object }, async () => {});
    reloaded.setFeedbackPromptHandler(() => prompts++);
    const th = reloaded.createThread({ kind: "markdown", path: "a.md" }, "x");
    reloaded.appendAiReply(th.id, "x", true);
    expect(prompts).toBe(1);
  });
});

describe("Feedback payload", () => {
  const env = { engineMode: "Local (Claude Code)", pluginVersion: "0.4.4", os: "macOS", locale: "zh" };

  it("carries only the message, optional contact and the labels shown in the window", () => {
    expect(buildFeedbackPayload({ sentiment: "idea", message: "  more maps  ", contact: "  " }, env)).toEqual({
      sentiment: "idea",
      message: "more maps",
      ...env,
    });
    expect(buildFeedbackPayload({ sentiment: "love", message: "x".repeat(3000), contact: "c".repeat(200) }, env)).toMatchObject({
      message: "x".repeat(2000),
      contact: "c".repeat(120),
    });
    expect(describeEngineForFeedback({ engineMode: "external_mcp", activeLocalAi: "claude", activeLocalAiLabel: "Claude Code" })).toBe(
      "Local (Claude Code)",
    );
  });

  it("strips the vault path, the note's name, absolute paths, file names and URL queries from error context", () => {
    const error =
      "ENOENT: open '/Users/alice/Vaults/Research/Papers/My Secret Draft.md' failed; see C:\\Users\\alice\\log.txt, " +
      "fetch https://api.example.com/v1/x?key=sk-123 failed, attachment budget.pdf missing. Please run /login";
    const redacted = redactErrorForFeedback(error, ["/Users/alice/Vaults/Research", "Papers/My Secret Draft.md", "My Secret Draft"]);

    for (const leaked of ["alice", "Research", "Secret", "Draft", "sk-123", "budget", "log.txt"]) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redacted).toContain("https://api.example.com");
    expect(redacted).toContain("Please run /login");
    expect(redactErrorForFeedback("e".repeat(500)).length).toBeLessThanOrEqual(301);
  });
});

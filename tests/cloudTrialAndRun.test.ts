import { beforeEach, describe, expect, it, vi } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}

const requestUrl = vi.fn();
const notices: string[] = [];
vi.mock("obsidian", () => ({
  Notice: class {
    constructor(message: string) {
      notices.push(message);
    }
  },
  Platform: { isMacOS: true, isWin: false, isLinux: false },
  requestUrl: (req: unknown) => requestUrl(req),
  normalizePath: (p: string) => p,
  TFile: class {},
  MarkdownView: class {},
}));

import { VersoToolExecutor } from "../src/core/tools";
import type { VaultBridge } from "../src/core/vaultBridge";
import { BuiltinAgentRunner } from "../src/engine/builtinRunner";
import { DUPLICATE_CALL_NOTE, RepeatedCallGuard } from "../src/engine/toolBatch";
import { setLocaleOverrideForTest } from "../src/i18n";
import { VersoStore } from "../src/state/store";
import type { ToolCallResult, VersoSettings } from "../src/types";

setLocaleOverrideForTest("en");

const NOTE = "Notes/draft.md";
const DIRECTIVE = "@ tighten this sentence";

function cloudStore(settings: Partial<VersoSettings> = {}) {
  return new VersoStore(
    { settings: { engineMode: "verso_cloud", cloudWorkerUrl: "https://cloud.test", defaultWriteMode: "suggestion", ...settings } },
    async () => {},
  );
}

function noteVault(files: Map<string, string>): VaultBridge {
  return {
    readFile: async (p: string) => files.get(p) ?? null,
    writeFile: async (p: string, c: string) => void files.set(p, c),
    applyNoteRangeEdits: async (p: string, _r: unknown, c: string) => void files.set(p, c),
  } as unknown as VaultBridge;
}

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

/** Answers each chat turn with the next scripted tool calls; other Cloud endpoints just succeed. */
function scriptChat(turns: Array<(body: { messages: Array<{ tool_call_id?: string; content?: string }> }) => unknown[]>) {
  const bodies: Array<{ messages: Array<{ tool_call_id?: string; content?: string }> }> = [];
  requestUrl.mockImplementation(async (req: { url: string; body: string }) => {
    if (!req.url.endsWith("/chat/completions")) return { status: 200, json: {}, headers: {} };
    const body = JSON.parse(req.body);
    bodies.push(body);
    const calls = turns[bodies.length - 1]?.(body) ?? [];
    return {
      status: 200,
      headers: {},
      json: { choices: [{ message: { content: calls.length ? null : "Done.", tool_calls: calls.length ? calls : undefined } }] },
    };
  });
  return bodies;
}

const revisionFrom = (body: { messages: Array<{ tool_call_id?: string; content?: string }> }, id: string) =>
  (JSON.parse(body.messages.find((m) => m.tool_call_id === id)!.content!) as { data: { revision: string } }).data.revision;

beforeEach(() => {
  requestUrl.mockReset();
  notices.length = 0;
});

describe("Free trial claim failures never claim the 50 runs are used", () => {
  async function runAt(store: VersoStore, callbacks = { onQuotaExhausted: vi.fn(), onOpenCloudSettings: vi.fn() }) {
    const thread = store.createThread({ kind: "markdown", path: NOTE, anchorText: DIRECTIVE }, "tighten this sentence");
    const executor = new VersoToolExecutor(store, noteVault(new Map([[NOTE, `${DIRECTIVE}\n`]])));
    await new BuiltinAgentRunner(store, executor, callbacks).runForTarget(NOTE, thread);
    return { callbacks, thread: store.getThread(thread.id)! };
  }

  it.each([
    [429, { ok: false, code: "ip_limit_reached", error: "limit" }, "Too many free trials were started from this network today"],
    [503, { ok: false, code: "trial_capacity_paused", error: "paused" }, "free trials are paused for today"],
  ])("HTTP %i shows its own Notice and leaves the trial unclaimed", async (status, json, expected) => {
    requestUrl.mockResolvedValue({ status, json, headers: {} });
    const store = cloudStore();
    const { callbacks, thread } = await runAt(store);

    expect(callbacks.onQuotaExhausted).not.toHaveBeenCalled();
    expect(notices).toEqual([expect.stringContaining(expected)]);
    expect(notices[0]).toContain("Local AI");
    expect(store.settings.trialClaimed).toBe(false);
    expect(thread.status).toBe("open");
  });

  it("a network failure says Verso Cloud was unreachable, not that Pro needs activating", async () => {
    requestUrl.mockRejectedValue(new Error("ENOTFOUND"));
    const store = cloudStore();
    const { callbacks } = await runAt(store);

    expect(callbacks.onQuotaExhausted).not.toHaveBeenCalled();
    expect(notices).toEqual(["Couldn't reach Verso Cloud to start your free trial. Check your connection or use Local AI."]);
    expect(store.settings.trialClaimed).toBe(false);
  });

  it("a signed-out trial with runs left opens Cloud settings to paste the token back, with no request", async () => {
    const store = cloudStore({ trialClaimed: true, cachedRunsRemaining: null });
    const { callbacks } = await runAt(store);

    expect(callbacks.onQuotaExhausted).not.toHaveBeenCalled();
    expect(callbacks.onOpenCloudSettings).toHaveBeenCalledOnce();
    expect(notices).toEqual(["Paste your Verso Cloud token to continue."]);
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it("only a trial known to be at 0 runs opens the quota modal", async () => {
    const store = cloudStore({ trialClaimed: true, cachedRunsRemaining: 0, cachedPlan: "trial" });
    const { callbacks } = await runAt(store);

    expect(callbacks.onQuotaExhausted).toHaveBeenCalledWith("trial");
    expect(callbacks.onOpenCloudSettings).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it("the Settings button claims with trigger settings_cta and stores the token", async () => {
    requestUrl.mockResolvedValue({
      status: 200,
      json: { ok: true, token: "vs_trial_abc", userId: "trl_1", plan: "trial", runsRemaining: 50 },
      headers: {},
    });
    const store = cloudStore({ engineMode: "builtin" });
    const claim = await new BuiltinAgentRunner(store, new VersoToolExecutor(store, noteVault(new Map()))).startCloudTrial();

    expect(claim).toEqual({ ok: true });
    expect(JSON.parse(requestUrl.mock.calls[0][0].body)).toMatchObject({ triggerKind: "settings_cta" });
    expect(store.settings).toMatchObject({ cloudToken: "vs_trial_abc", trialClaimed: true, cachedRunsRemaining: 50 });
  });
});

describe("Inline @ runs end at the diff", () => {
  function inlineRun(store: VersoStore, files: Map<string, string>) {
    const thread = store.createThread({ kind: "markdown", path: NOTE, anchorText: DIRECTIVE }, "tighten this sentence");
    return { thread, runner: new BuiltinAgentRunner(store, new VersoToolExecutor(store, noteVault(files))) };
  }

  const propose = (body: Parameters<typeof revisionFrom>[0], extra: Record<string, unknown> = {}) =>
    toolCall("p", "verso_propose_suggestion", {
      path: NOTE,
      expectedRevision: revisionFrom(body, "r"),
      targetText: DIRECTIVE,
      replacementText: "A tighter sentence.",
      ...extra,
    });

  it("posts the rationale as the reply locally and stops after the proposing turn", async () => {
    const store = cloudStore({ cloudToken: "vs_live" });
    const { thread, runner } = inlineRun(store, new Map([[NOTE, `${DIRECTIVE}\n`]]));
    const bodies = scriptChat([
      () => [toolCall("r", "verso_read_note", { path: NOTE })],
      (body) => [propose(body, { commentId: thread.id, rationale: "Cut the filler words." })],
      () => [toolCall("x", "verso_reply_comment", { commentId: thread.id, message: "never sent", resolve: true })],
    ]);

    await runner.runForTarget(NOTE, thread);

    expect(bodies).toHaveLength(2);
    const after = store.getThread(thread.id)!;
    expect(after.status).toBe("resolved");
    expect(after.messages.filter((m) => m.author === "ai").map((m) => m.text)).toEqual(["Cut the filler words."]);
    expect(store.getPendingSuggestions(NOTE)).toHaveLength(1);
  });

  it("falls back to a stock reply without a rationale, and never doubles a reply the model already sent", async () => {
    const store = cloudStore({ cloudToken: "vs_live" });
    const { thread, runner } = inlineRun(store, new Map([[NOTE, `${DIRECTIVE}\n`]]));
    const bodies = scriptChat([
      () => [toolCall("r", "verso_read_note", { path: NOTE })],
      (body) => [propose(body)],
    ]);
    await runner.runForTarget(NOTE, thread);
    expect(bodies).toHaveLength(2);
    expect(store.getThread(thread.id)!.messages.at(-1)!.text).toBe("Suggestion ready: accept or reject it in the note.");

    const store2 = cloudStore({ cloudToken: "vs_live" });
    const second = inlineRun(store2, new Map([[NOTE, `${DIRECTIVE}\n`]]));
    scriptChat([
      () => [toolCall("r", "verso_read_note", { path: NOTE })],
      (body) => [
        propose(body, { rationale: "Shorter." }),
        toolCall("x", "verso_reply_comment", { commentId: second.thread.id, message: "Model reply.", resolve: true }),
      ],
    ]);
    await second.runner.runForTarget(NOTE, second.thread);
    expect(store2.getThread(second.thread.id)!.messages.filter((m) => m.author === "ai").map((m) => m.text)).toEqual([
      "Model reply.",
    ]);
  });

  it("keeps going after a failed proposal and ends at the first one that lands", async () => {
    const store = cloudStore({ cloudToken: "vs_live" });
    const { thread, runner } = inlineRun(store, new Map([[NOTE, `${DIRECTIVE}\n`]]));
    const bodies = scriptChat([
      () => [toolCall("r", "verso_read_note", { path: NOTE })],
      (body) => [propose(body, { expectedRevision: "stale" })],
      (body) => [propose(body)],
    ]);

    await runner.runForTarget(NOTE, thread);

    expect(bodies).toHaveLength(3);
    expect(store.getThread(thread.id)!.status).toBe("resolved");
  });

  it("keeps going while other threads on the note still need an answer", async () => {
    const store = cloudStore({ cloudToken: "vs_live" });
    const { thread, runner } = inlineRun(store, new Map([[NOTE, `${DIRECTIVE}\n@ and add a title\n`]]));
    const other = store.createThread({ kind: "markdown", path: NOTE, anchorText: "@ and add a title" }, "and add a title");
    const bodies = scriptChat([
      () => [toolCall("r", "verso_read_note", { path: NOTE })],
      (body) => [propose(body, { commentId: thread.id })],
    ]);

    await runner.runForTarget(NOTE, thread);

    expect(bodies).toHaveLength(3);
    expect(store.getThread(other.id)!.messages.some((m) => m.author === "ai")).toBe(false);
  });
});

describe("Identical repeated lookups", () => {
  it("answers a repeat of the same external lookup from the first call, even within one parallel turn", async () => {
    const guard = new RepeatedCallGuard();
    let calls = 0;
    const execute = async (): Promise<ToolCallResult> => {
      calls++;
      return { ok: false, error: "blocked" };
    };
    const args = { url: "https://example.com/a" };
    const [a, b] = await Promise.all([guard.run("web_fetch", args, execute), guard.run("web_fetch", { ...args }, execute)]);
    const c = await guard.run("web_fetch", args, execute);

    expect(calls).toBe(1);
    expect(a).toEqual({ ok: false, error: "blocked" });
    expect(b).toEqual({ ok: false, error: "blocked", note: DUPLICATE_CALL_NOTE });
    expect(c.note).toBe(DUPLICATE_CALL_NOTE);

    await guard.run("web_fetch", { url: "https://example.com/b" }, execute);
    expect(calls).toBe(2);
  });

  it("re-runs vault reads, whose answer can change after an edit in the same run", async () => {
    const guard = new RepeatedCallGuard();
    let calls = 0;
    const execute = async (): Promise<ToolCallResult> => ({ ok: true, data: ++calls });
    await guard.run("verso_read_note", { path: NOTE }, execute);
    const again = await guard.run("verso_read_note", { path: NOTE }, execute);
    expect(again).toEqual({ ok: true, data: 2 });
  });

  it("sends the model the cached result with the duplicate note in a real run", async () => {
    const store = cloudStore({ cloudToken: "vs_live" });
    const execute = vi.fn(async (name: string): Promise<ToolCallResult> => ({ ok: true, data: { name, text: "page" } }));
    const executor = {
      execute,
      getDefinitionsAsync: async () => [],
      getRemoteToolStatusLabel: () => null,
    } as unknown as VersoToolExecutor;
    const thread = store.createThread({ kind: "files", path: NOTE, anchorText: "" }, "summarize the page");
    const fetchPage = (id: string) => toolCall(id, "web_fetch", { url: "https://example.com/paper" });
    const bodies = scriptChat([() => [fetchPage("f1")], () => [fetchPage("f2")], () => []]);

    await new BuiltinAgentRunner(store, executor).runForTarget(NOTE, thread);

    expect(execute).toHaveBeenCalledOnce();
    const second = JSON.parse(bodies[2].messages.find((m) => m.tool_call_id === "f2")!.content!);
    expect(second).toEqual({ ok: true, data: { name: "web_fetch", text: "page" }, note: DUPLICATE_CALL_NOTE });
  });
});

describe("First-install onboarding flag", () => {
  it("is unset only on a fresh install; any saved data counts as an existing install", () => {
    expect(new VersoStore(null, async () => {}).settings.onboardingShown).toBe(false);
    expect(new VersoStore({ settings: { engineMode: "builtin" } }, async () => {}).settings.onboardingShown).toBe(true);
    expect(new VersoStore({ settings: { onboardingShown: false } }, async () => {}).settings.onboardingShown).toBe(false);
  });
});

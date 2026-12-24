import {
  ActivityEntry,
  ActivityStatus,
  CommentThread,
  DEFAULT_SETTINGS,
  PendingSuggestion,
  PersistedData,
  TaskTarget,
  VersoSettings,
} from "../types";
import { FEEDBACK_PROMPT_AFTER_SUCCESSES } from "../core/feedback";
import { buildCliCommandTemplate, cliAgentForTemplate } from "../engine/localDetector";
import { t } from "../i18n";

export interface QueuedWakeupEvent {
  eventId: string;
  targetPath: string;
  triggerCommentId: string;
  createdAt: number;
}

type StoreListener = () => void;

interface Waiter {
  resolve: (events: QueuedWakeupEvent[]) => void;
  timer: number;
}

export function createId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`;
}

const BIN = String.raw`(\S+|"[^"]+")`;
/** Default CLI templates shipped by earlier versions. */
const LEGACY_CLI_TEMPLATES: Array<{ agent: "claude" | "codex"; pattern: RegExp }> = [
  // claude 0.4.1: relied on a user-scope `claude mcp add`
  {
    agent: "claude",
    pattern: new RegExp(String.raw`^${BIN} -p "\{\{prompt\}\}" --allowedTools "mcp__obsidian-verso__\*"$`),
  },
  // claude 0.4.2 (no Read: vault PDFs unreadable) and 0.4.3–0.4.5 (prompt as an argument breaks cmd.exe)
  {
    agent: "claude",
    pattern: new RegExp(
      String.raw`^${BIN} -p "\{\{prompt\}\}" --mcp-config "\{\{mcpConfig\}\}" --strict-mcp-config --tools "(Read,)?WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__\*,WebFetch,WebSearch"$`,
    ),
  },
  // claude 0.4.6–0.4.7: Verso Cloud research tools not pre-approved
  {
    agent: "claude",
    pattern: new RegExp(
      String.raw`^${BIN} -p --mcp-config "\{\{mcpConfig\}\}" --strict-mcp-config --tools "Read,WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__\*,WebFetch,WebSearch"$`,
    ),
  },
  // codex ≤0.4.5: fails outside Git repos, cannot reach Verso tools, prompt as an argument
  { agent: "codex", pattern: new RegExp(String.raw`^${BIN} exec "\{\{prompt\}\}"$`) },
];

/** Upgrades an untouched default CLI template from an earlier version; custom templates are kept. */
export function upgradeLegacyCliTemplate(template: string): string {
  for (const { agent, pattern } of LEGACY_CLI_TEMPLATES) {
    const m = template.trim().match(pattern);
    const bin = m?.[1].replace(/^"|"$/g, "");
    if (bin && new RegExp(`(^|[\\\\/])${agent}(\\.(exe|cmd|bat))?$`, "i").test(bin)) {
      return buildCliCommandTemplate(agent, bin);
    }
  }
  return template;
}

const CLI_KINDS = new Set<VersoSettings["activeLocalAi"]>(["agy", "claude", "codex", "gemini", "pi"]);

/**
 * Keeps the active CLI's identity in step with the template that actually runs, so a hand-edited
 * template (e.g. Claude → Codex) never leaves the status bar and activity log naming the old CLI.
 */
export function alignActiveCliWithTemplate(settings: VersoSettings): Partial<VersoSettings> {
  if (!CLI_KINDS.has(settings.activeLocalAi)) return {};
  const cli = cliAgentForTemplate(settings.cliCommandTemplate);
  if (!cli || cli.id === settings.activeLocalAi) return {};
  return { activeLocalAi: cli.id, activeLocalAiLabel: cli.name };
}

export class VersoStore {
  settings: VersoSettings;
  threads: CommentThread[] = [];
  suggestions: PendingSuggestion[] = [];
  activities: ActivityEntry[] = [];

  private listeners = new Set<StoreListener>();
  private externalQueue: QueuedWakeupEvent[] = [];
  private externalWaiters: Waiter[] = [];
  private persistFn: (data: PersistedData) => Promise<void>;
  private saveTimer: number | null = null;
  private feedbackPromptHandler: (() => void) | null = null;

  constructor(
    initial: Partial<PersistedData> | null,
    persistFn: (data: PersistedData) => Promise<void>,
  ) {
    this.persistFn = persistFn;
    this.settings = {
      ...DEFAULT_SETTINGS,
      // Saved data predating the setting means an existing install, which never gets the first-install Notice.
      ...(initial ? { onboardingShown: true } : {}),
      ...(initial?.settings ?? {}),
    };
    // Upgrade untouched legacy default (12) to 20 so multi-step research workflows have room to finish cleanly
    if (this.settings.maxAgentSteps === 12) {
      this.settings.maxAgentSteps = DEFAULT_SETTINGS.maxAgentSteps;
    }
    this.settings.cliCommandTemplate = upgradeLegacyCliTemplate(this.settings.cliCommandTemplate);
    Object.assign(this.settings, alignActiveCliWithTemplate(this.settings));
    this.threads = Array.isArray(initial?.threads) ? initial.threads : [];
    this.failInterruptedThreads();
    this.suggestions = Array.isArray(initial?.suggestions) ? initial.suggestions : [];
    this.activities = Array.isArray(initial?.activities) ? initial.activities.slice(-200) : [];
  }

  /** No run survives a reload, so persisted "working" threads would otherwise spin forever and block Enter. */
  private failInterruptedThreads(): void {
    for (const thread of this.threads) {
      if (thread.status !== "working") continue;
      thread.status = "open";
      thread.progressLabel = undefined;
      thread.lastError = t("errorInterruptedByRestart");
    }
  }

  setFeedbackPromptHandler(handler: (() => void) | null): void {
    this.feedbackPromptHandler = handler;
  }

  /** An accepted diff, or a task the agent finished without one. Fires the feedback hint once. */
  private recordSuccess(): void {
    const count = this.settings.completedSuccessCount + 1;
    const due = count >= FEEDBACK_PROMPT_AFTER_SUCCESSES && !this.settings.feedbackPromptShown;
    this.settings = {
      ...this.settings,
      completedSuccessCount: count,
      feedbackPromptShown: this.settings.feedbackPromptShown || due,
    };
    if (due) this.feedbackPromptHandler?.();
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error("[obsidian-verso] store listener error:", err);
      }
    }
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, 200);
  }

  async flushSave(): Promise<void> {
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.persistFn({
      settings: this.settings,
      threads: this.threads,
      suggestions: this.suggestions,
      activities: this.activities.slice(-200),
    });
  }

  updateSettings(patch: Partial<VersoSettings>): void {
    this.settings = { ...this.settings, ...patch };
    this.emit();
  }

  createThread(target: TaskTarget, instruction: string): CommentThread {
    const now = Date.now();
    const thread: CommentThread = {
      id: createId("cmt"),
      target,
      status: "working",
      messages: [
        {
          id: createId("msg"),
          author: "human",
          text: instruction.trim(),
          createdAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    this.threads.push(thread);
    this.emit();
    return thread;
  }

  getThread(commentId: string): CommentThread | undefined {
    return this.threads.find((t) => t.id === commentId);
  }

  getThreadsForPath(path: string, includeResolved = false): CommentThread[] {
    return this.threads.filter(
      (t) => t.target.path === path && (includeResolved || t.status !== "resolved"),
    );
  }

  /**
   * Anti-loop state machine (Rule 6):
   * Returns unresolved threads whose LAST message is from a human author.
   * Any thread whose last message is from "ai" awaits human reply and is skipped.
   */
  getActionableHumanThreads(path?: string): CommentThread[] {
    return this.threads.filter((t) => {
      if (path && t.target.path !== path) return false;
      if (t.status === "resolved") return false;
      const last = t.messages[t.messages.length - 1];
      return Boolean(last && last.author === "human");
    });
  }

  appendHumanReply(commentId: string, text: string): CommentThread | null {
    const thread = this.getThread(commentId);
    if (!thread) return null;
    const now = Date.now();
    thread.messages.push({
      id: createId("msg"),
      author: "human",
      text: text.trim(),
      createdAt: now,
    });
    thread.status = "working";
    thread.lastError = undefined;
    thread.updatedAt = now;
    this.emit();
    return thread;
  }

  appendAiReply(commentId: string, text: string, resolve: boolean): CommentThread | null {
    const thread = this.getThread(commentId);
    if (!thread) return null;
    const now = Date.now();
    thread.messages.push({
      id: createId("msg"),
      author: "ai",
      text: text.trim(),
      createdAt: now,
    });
    thread.status = resolve ? "resolved" : "awaiting_human";
    thread.progressLabel = undefined;
    if (resolve) this.removeExternalWakeups(commentId);
    // A proposed diff only counts once the human accepts it.
    if (resolve && !this.suggestions.some((s) => s.commentId === commentId)) this.recordSuccess();
    thread.updatedAt = now;
    this.emit();
    return thread;
  }

  setThreadStatus(commentId: string, status: CommentThread["status"]): void {
    const thread = this.getThread(commentId);
    if (!thread) return;
    thread.status = status;
    if (status !== "working") thread.progressLabel = undefined;
    if (status !== "open") thread.lastError = undefined;
    // A run can resolve its thread and keep running; never leave the task queued for MCP clients.
    if (status === "resolved") this.removeExternalWakeups(commentId);
    thread.updatedAt = Date.now();
    this.emit();
  }

  markThreadFailed(commentId: string, error: string): void {
    const thread = this.getThread(commentId);
    if (!thread) return;
    thread.status = "open";
    thread.progressLabel = undefined;
    thread.lastError = error;
    thread.updatedAt = Date.now();
    this.removeExternalWakeups(commentId);
    this.emit();
  }

  setThreadProgress(commentId: string, progressLabel: string): void {
    const thread = this.getThread(commentId);
    if (!thread || thread.status !== "working") return;
    thread.progressLabel = progressLabel;
    thread.updatedAt = Date.now();
    this.emit();
  }

  /** A re-submitted `@` directive replaces earlier failed/abandoned runs of the same line. */
  supersedeOpenThreads(path: string, anchorText: string): number {
    let count = 0;
    for (const thread of this.threads) {
      if (
        thread.status === "open" &&
        thread.target.path === path &&
        thread.target.anchorText === anchorText
      ) {
        thread.status = "resolved";
        thread.lastError = undefined;
        thread.updatedAt = Date.now();
        this.removeExternalWakeups(thread.id);
        count++;
      }
    }
    if (count > 0) this.emit();
    return count;
  }

  setWorkingProgressForPath(path: string, progressLabel: string): void {
    let changed = false;
    for (const thread of this.threads) {
      if (thread.target.path === path && thread.status === "working") {
        thread.progressLabel = progressLabel;
        thread.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  resolveThread(commentId: string): void {
    this.setThreadStatus(commentId, "resolved");
  }

  createSuggestion(input: {
    notePath: string;
    commentId?: string;
    mode?: "replace" | "append";
    targetText: string;
    replacementText: string;
    rationale?: string;
    expandOriginal?: boolean;
  }): PendingSuggestion {
    const suggestion: PendingSuggestion = {
      id: createId("sug"),
      notePath: input.notePath,
      commentId: input.commentId,
      ...(input.mode ? { mode: input.mode } : {}),
      targetText: input.targetText,
      replacementText: input.replacementText,
      rationale: input.rationale,
      expandOriginal: input.expandOriginal,
      status: "pending",
      createdAt: Date.now(),
    };
    this.suggestions.push(suggestion);
    this.emit();
    return suggestion;
  }

  getSuggestion(suggestionId: string): PendingSuggestion | undefined {
    return this.suggestions.find((s) => s.id === suggestionId);
  }

  getPendingSuggestions(notePath?: string): PendingSuggestion[] {
    return this.suggestions.filter(
      (s) => s.status === "pending" && (!notePath || s.notePath === notePath),
    );
  }

  setSuggestionStatus(suggestionId: string, status: PendingSuggestion["status"]): void {
    const suggestion = this.getSuggestion(suggestionId);
    if (!suggestion) return;
    if (status === "accepted" && suggestion.status !== "accepted") this.recordSuccess();
    suggestion.status = status;
    this.emit();
  }

  addActivity(
    targetPath: string,
    summary: string,
    status: ActivityStatus,
    commentId?: string,
  ): ActivityEntry {
    const entry: ActivityEntry = {
      id: createId("act"),
      timestamp: Date.now(),
      targetPath,
      commentId,
      summary,
      status,
    };
    this.activities.push(entry);
    if (this.activities.length > 200) {
      this.activities = this.activities.slice(-200);
    }
    this.emit();
    return entry;
  }

  clearCompletedActivities(): void {
    this.activities = this.activities.filter(
      (a) => a.status === "queued" || a.status === "running",
    );
    this.emit();
  }

  enqueueExternalWakeup(targetPath: string, triggerCommentId: string): QueuedWakeupEvent {
    const ev: QueuedWakeupEvent = {
      eventId: createId("evt"),
      targetPath,
      triggerCommentId,
      createdAt: Date.now(),
    };
    if (this.externalWaiters.length > 0) {
      const waiter = this.externalWaiters.shift()!;
      window.clearTimeout(waiter.timer);
      waiter.resolve([ev]);
    } else {
      this.externalQueue.push(ev);
    }
    return ev;
  }

  removeExternalWakeups(commentId: string): void {
    this.externalQueue = this.externalQueue.filter((ev) => ev.triggerCommentId !== commentId);
  }

  hasActiveExternalWaiter(): boolean {
    return this.externalWaiters.length > 0;
  }

  getExternalQueueSize(): number {
    return this.externalQueue.length;
  }

  /**
   * Long-polling hook for external MCP agents (`verso_wait_for_tasks`).
   * Returns immediately if queued events or actionable human threads exist,
   * otherwise waits up to timeoutMs for the next human trigger.
   */
  waitForExternalTasks(timeoutMs: number): Promise<QueuedWakeupEvent[]> {
    if (this.externalQueue.length > 0) {
      const batch = this.externalQueue.splice(0, this.externalQueue.length);
      return Promise.resolve(batch);
    }

    // Also pick up any persisted actionable human threads that haven't been answered yet
    const actionable = this.getActionableHumanThreads();
    if (actionable.length > 0) {
      const seenPaths = new Set<string>();
      const synthetic: QueuedWakeupEvent[] = [];
      for (const thread of actionable) {
        if (!seenPaths.has(thread.target.path)) {
          seenPaths.add(thread.target.path);
          synthetic.push({
            eventId: createId("evt"),
            targetPath: thread.target.path,
            triggerCommentId: thread.id,
            createdAt: thread.updatedAt,
          });
        }
      }
      return Promise.resolve(synthetic);
    }

    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        const idx = this.externalWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.externalWaiters.splice(idx, 1);
        resolve([]);
      }, Math.max(1000, Math.min(timeoutMs, 120_000)));
      this.externalWaiters.push({ resolve, timer });
    });
  }

  disposeWaiters(): void {
    while (this.externalWaiters.length > 0) {
      const waiter = this.externalWaiters.shift()!;
      window.clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
  }
}

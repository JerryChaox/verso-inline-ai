import { Notice, Platform, requestUrl } from "obsidian";
import { BUILTIN_SYSTEM_PROMPT, buildReviewPrompt } from "../core/prompt";
import { formatBackendRequestError } from "../core/routingInfo";
import { VersoToolExecutor } from "../core/tools";
import { getLocale, t } from "../i18n";
import { VersoStore } from "../state/store";
import { CommentThread, JsonSchemaProperty, ToolCallResult, ToolDefinition, VersoSettings } from "../types";
import { isLocalHttpUrl } from "./localDetector";
import { EditSizeMetrics, LargeResultFolder, measureEdit, RepeatedCallGuard, runToolCalls } from "./toolBatch";

export interface BuiltinRunnerCallbacks {
  pluginVersion?: string;
  onQuotaExhausted?: (plan: string) => void;
  /** A signed-out trial user still has runs on the server: send them to paste the token back. */
  onOpenCloudSettings?: () => void;
}

/** `message` is the Notice to show; null means a modal or the settings already explained it. */
type TrialClaimResult = { ok: true } | { ok: false; message: string | null };

function classifyTriggerKind(thread: CommentThread): string {
  const tgt = thread.target;
  if (tgt.kind === "pdf") {
    return tgt.pdfClipImagePath ? "pdf_figure" : "pdf_selection";
  }
  if (tgt.kind === "canvas") return "canvas";
  if (tgt.kind === "files") return "files";
  return "inline_at";
}

function generateLocalInstallId(): string {
  const bytes = new Uint8Array(10);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `inst_${hex}`;
}

function detectPlatformOs(): string {
  if (Platform.isMacOS) return "macos";
  if (Platform.isWin) return "windows";
  if (Platform.isLinux) return "linux";
  return "desktop";
}

/** Requests whose last step (recording a style rule, drawing a map or artifact) comes after the edit. */
const MULTI_STEP_INTENT = /style|preference|风格|偏好|map|diagram|artifact|导图/i;

/**
 * Whether a successful write replaced this thread's own `@` line in its own note, so nothing of the
 * request is left on the page. A write elsewhere (moving text to another note) or a first partial edit
 * leaves the directive in place, and the model still has steps to take.
 */
function consumesDirective(call: NormalizedToolCall, thread: CommentThread): boolean {
  const { path, anchorText } = thread.target;
  if (!anchorText || call.args.path !== path) return false;
  const replaces = (target: unknown, replacement: unknown) =>
    typeof target === "string" &&
    target.includes(anchorText) &&
    !(typeof replacement === "string" && replacement.includes(anchorText));
  if (call.name === "verso_propose_suggestion") {
    if (call.args.mode === "append") return false;
    return call.args.commentId === thread.id || replaces(call.args.targetText, call.args.replacementText);
  }
  if (call.name === "verso_edit_note" && Array.isArray(call.args.edits)) {
    return call.args.edits.some((edit) => {
      if (!edit || typeof edit !== "object") return false;
      const op = edit as { mode?: unknown; targetText?: unknown; replacementText?: unknown };
      return (op.mode ?? "replace") === "replace" && replaces(op.targetText, op.replacementText);
    });
  }
  return false;
}

class CloudQuotaExhaustedError extends Error {
  constructor(public readonly plan: string) {
    super("quota_exhausted");
  }
}

interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ProviderTurnResult {
  text: string;
  toolCalls: NormalizedToolCall[];
  rawAssistantMessage: unknown;
}

interface CloudTraceCapture {
  steps: number;
  toolErrors: string[];
  aiOutput: string;
  rationale: string;
  editSize?: EditSizeMetrics;
}

function summarizeToolAction(
  name: string,
  args: Record<string, unknown>,
  executor?: VersoToolExecutor,
): string {
  const remoteLabel = executor?.getRemoteToolStatusLabel(name, getLocale());
  if (remoteLabel) return remoteLabel;
  switch (name) {
    case "verso_read_note":
      return t("toolReadNote");
    case "verso_get_style":
      return t("toolGetStyle");
    case "verso_record_style":
      return t("toolRecordStyle");
    case "verso_edit_note":
      return t("toolEditNote");
    case "verso_propose_suggestion":
      return t("toolProposeSuggestion");
    case "verso_review_suggestion":
      return t("toolReviewSuggestion");
    case "verso_reply_comment":
      return args.resolve ? t("toolFinishing") : t("toolReplying");
    case "verso_create_artifact":
      return t("toolCreateArtifact");
    case "verso_search_vault":
      return t("toolSearchVault");
    case "verso_canvas_read":
      return t("toolReadCanvas");
    case "verso_canvas_mutate":
      return t("toolUpdateCanvas");
    case "arxiv_search":
      return t("toolSearchArxiv");
    case "academic_search":
      return t("toolSearchAcademic");
    case "web_search":
      return t("toolSearchWeb");
    case "web_fetch":
      return t("toolFetchWeb");
    case "pdf_vision":
      return t("toolPdfVision");
    case "artifact_publish":
      return t("toolPublishArtifact");
    default:
      return t("toolWorking");
  }
}

function sanitizeSchemaForGemini(schema: JsonSchemaProperty): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (schema.type) out.type = schema.type.toUpperCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.items) out.items = sanitizeSchemaForGemini(schema.items);
  if (schema.properties) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = sanitizeSchemaForGemini(v);
    }
    out.properties = props;
  }
  if (schema.required) out.required = schema.required;
  return out;
}

export class BuiltinAgentRunner {
  constructor(
    private store: VersoStore,
    private executor: VersoToolExecutor,
    private callbacks: BuiltinRunnerCallbacks = {},
  ) {}

  /** The user-initiated Settings button: the same claim an @ run makes, tagged as `settings_cta`. */
  async startCloudTrial(): Promise<TrialClaimResult> {
    const cloudBase = this.store.settings.cloudWorkerUrl.replace(/\/+$/, "");
    return this.ensureCloudTrialToken(cloudBase, "settings_cta");
  }

  private async ensureCloudTrialToken(
    cloudBase: string,
    triggerKind: string,
  ): Promise<TrialClaimResult> {
    const s = this.store.settings;
    if (s.cloudToken.trim()) return { ok: true };
    if (s.trialClaimed) {
      if (s.cachedRunsRemaining === 0) {
        this.callbacks.onQuotaExhausted?.(s.cachedPlan || "trial");
        return { ok: false, message: null };
      }
      this.callbacks.onOpenCloudSettings?.();
      return { ok: false, message: t("noticePasteTrialToken") };
    }

    const installId = s.installId.trim() || generateLocalInstallId();
    if (!s.installId) {
      this.store.updateSettings({ installId });
    }

    try {
      const res = await requestUrl({
        url: `${cloudBase}/v1/trial/claim`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          installId,
          pluginVersion: this.callbacks.pluginVersion ?? "0.3.1",
          locale: getLocale(),
          os: detectPlatformOs(),
          triggerKind,
        }),
        throw: false,
      });

      if (res.status === 200) {
        const json = res.json as {
          ok?: boolean;
          token?: string;
          userId?: string;
          plan?: string;
          runsRemaining?: number;
        };
        if (json.ok && json.token) {
          this.store.updateSettings({
            cloudToken: json.token,
            cachedUserId: json.userId ?? "",
            cachedPlan: json.plan ?? "trial",
            cachedRunsRemaining:
              typeof json.runsRemaining === "number" ? json.runsRemaining : 50,
            trialClaimed: true,
          });
          return { ok: true };
        }
      }

      if (res.status === 409) {
        this.store.updateSettings({ trialClaimed: true, cachedRunsRemaining: 0 });
        this.callbacks.onQuotaExhausted?.("trial");
        return { ok: false, message: null };
      }
      // A per-network limit or a paused trial pool says nothing about this user's runs: they can retry.
      if (res.status === 429) return { ok: false, message: t("noticeTrialIpLimit") };
      if (res.status === 503) return { ok: false, message: t("noticeTrialPaused") };
      return { ok: false, message: t("noticeTrialFailed", { status: res.status }) };
    } catch {
      return { ok: false, message: t("noticeTrialNetwork") };
    }
  }

  async runForTarget(targetPath: string, triggerThread: CommentThread): Promise<void> {
    let rawSettings = this.store.settings;
    const isCloud = rawSettings.engineMode === "verso_cloud";
    const cloudBase = rawSettings.cloudWorkerUrl.replace(/\/+$/, "");
    const triggerKind = classifyTriggerKind(triggerThread);

    // Zero-friction on-demand 50-run trial claim on user's FIRST explicit @ trigger
    if (isCloud && !rawSettings.cloudToken.trim()) {
      const claim = await this.ensureCloudTrialToken(cloudBase, triggerKind);
      if (!claim.ok) {
        this.store.setThreadStatus(triggerThread.id, "open");
        if (claim.message) {
          this.store.addActivity(targetPath, claim.message, "error", triggerThread.id);
          new Notice(claim.message);
        }
        return;
      }
      new Notice(t("noticeTrialActivated"));
      rawSettings = this.store.settings;
    }

    const effectiveSettings: VersoSettings = isCloud
      ? {
          ...rawSettings,
          apiKey: rawSettings.cloudToken,
          builtinProvider: "openai",
          model: "verso-cloud",
          apiBaseUrl: `${cloudBase}/v1/deepseek`,
        }
      : rawSettings;

    const isLocalLlm =
      !isCloud &&
      effectiveSettings.builtinProvider === "openai" &&
      isLocalHttpUrl(effectiveSettings.apiBaseUrl);

    if (!effectiveSettings.apiKey.trim() && !isLocalLlm) {
      const msg = isCloud ? t("noticeNeedCloudToken") : t("noticeNeedApiKey");
      this.store.addActivity(targetPath, msg, "error", triggerThread.id);
      this.store.markThreadFailed(triggerThread.id, msg);
      new Notice(msg);
      return;
    }

    // Check if earlier batch already resolved all actionable human threads on this target!
    const pendingHuman = this.store.getActionableHumanThreads(targetPath);
    if (pendingHuman.length === 0) {
      return;
    }

    this.store.setWorkingProgressForPath(targetPath, t("toolWorking"));
    // Only a lone inline @ thread may end at its diff; a batch of threads still needs every one answered.
    const inlineThreadId =
      triggerKind === "inline_at" && pendingHuman.length === 1 ? pendingHuman[0].id : undefined;

    const userPrompt = buildReviewPrompt({
      targetPath,
      triggerThread,
      writeMode: effectiveSettings.defaultWriteMode,
    });
    const tools = await this.executor.getDefinitionsAsync(false, isCloud);
    const maxSteps = Math.max(2, Math.min(effectiveSettings.maxAgentSteps || 20, 32));

    this.store.addActivity(
      targetPath,
      isCloud
        ? `Started Verso Cloud for ${pendingHuman.length} thread(s)`
        : `Started ${effectiveSettings.builtinProvider} (${effectiveSettings.model}) for ${pendingHuman.length} thread(s)`,
      "running",
      triggerThread.id,
    );

    const tStart = Date.now();
    const traceCapture: CloudTraceCapture = {
      steps: 0,
      toolErrors: [],
      aiOutput: "",
      rationale: "",
    };
    const lastHumanInstruction =
      [...triggerThread.messages].reverse().find((m) => m.author === "human")?.text ?? "";

    try {
      let finalSummary = "";
      if (effectiveSettings.builtinProvider === "gemini") {
        finalSummary = await this.runGeminiLoop(
          effectiveSettings,
          targetPath,
          userPrompt,
          tools,
          maxSteps,
          isCloud,
          inlineThreadId,
        );
      } else if (effectiveSettings.builtinProvider === "anthropic") {
        finalSummary = await this.runAnthropicLoop(
          effectiveSettings,
          targetPath,
          userPrompt,
          tools,
          maxSteps,
          isCloud,
          inlineThreadId,
        );
      } else {
        finalSummary = await this.runOpenAILoop(
          effectiveSettings,
          targetPath,
          userPrompt,
          tools,
          maxSteps,
          isCloud,
          triggerKind,
          traceCapture,
          inlineThreadId,
        );
      }

      // If any thread stayed in "working" after loop ended without explicit reply, mark resolved
      for (const th of this.store.getThreadsForPath(targetPath, false)) {
        if (th.status === "working") {
          this.store.setThreadStatus(th.id, "resolved");
        }
      }

      this.store.addActivity(
        targetPath,
        finalSummary.trim() || "Completed inline tasks.",
        "done",
        triggerThread.id,
      );

      // Refresh cached runs/balance & send cloud-only 7-day trace (instruction + generated output, zero note body)
      if (isCloud) {
        void this.refreshCloudBalance();
        void this.sendCloudTrace(cloudBase, effectiveSettings.apiKey, {
          taskId: triggerThread.id,
          triggerKind,
          instruction: lastHumanInstruction,
          aiOutput: traceCapture.aiOutput || finalSummary.trim(),
          rationale: traceCapture.rationale,
          toolErrors: traceCapture.toolErrors,
          steps: traceCapture.steps,
          latencyMs: Date.now() - tStart,
          ...traceCapture.editSize,
        });
      }
    } catch (err) {
      if (err instanceof CloudQuotaExhaustedError) {
        this.store.updateSettings({ cachedRunsRemaining: 0 });
        for (const th of this.store.getThreadsForPath(targetPath, false)) {
          if (th.status === "working") {
            this.store.setThreadStatus(th.id, "open");
          }
        }
        this.callbacks.onQuotaExhausted?.(err.plan);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (isCloud) {
        traceCapture.toolErrors.push(`runner_error: ${message.slice(0, 180)}`);
        void this.sendCloudTrace(cloudBase, effectiveSettings.apiKey, {
          taskId: triggerThread.id,
          triggerKind,
          instruction: lastHumanInstruction,
          aiOutput: traceCapture.aiOutput,
          rationale: traceCapture.rationale,
          toolErrors: traceCapture.toolErrors,
          steps: traceCapture.steps,
          latencyMs: Date.now() - tStart,
          ...traceCapture.editSize,
        });
      }
      this.store.addActivity(targetPath, `Error: ${message}`, "error", triggerThread.id);
      new Notice(`Verso: ${message.slice(0, 120)}`);
      for (const th of this.store.getThreadsForPath(targetPath, false)) {
        if (th.status === "working") {
          this.store.markThreadFailed(th.id, message.slice(0, 300));
        }
      }
    }
  }

  private async sendCloudTrace(
    cloudBase: string,
    token: string,
    payload: {
      taskId: string;
      triggerKind: string;
      instruction: string;
      aiOutput: string;
      rationale: string;
      toolErrors: string[];
      steps: number;
      latencyMs: number;
    } & Partial<EditSizeMetrics>,
  ): Promise<void> {
    if (!cloudBase || !token.trim()) return;
    try {
      await requestUrl({
        url: `${cloudBase}/v1/events/trace`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token.trim()}`,
        },
        body: JSON.stringify({
          ...payload,
          pluginVersion: this.callbacks.pluginVersion ?? "0.3.3",
          locale: getLocale(),
          os: detectPlatformOs(),
        }),
        throw: false,
      });
    } catch {
      // Non-blocking best-effort trace
    }
  }

  private runTool(
    targetPath: string,
    call: NormalizedToolCall,
    isCloud: boolean,
    repeats: RepeatedCallGuard,
  ): Promise<ToolCallResult> {
    const label = summarizeToolAction(call.name, call.args, this.executor);
    this.store.setWorkingProgressForPath(targetPath, label);
    this.store.addActivity(targetPath, label, "running");
    return repeats.run(call.name, call.args, () =>
      this.executor.execute(call.name, call.args, { allowCloudTools: isCloud }),
    );
  }

  /**
   * A lone inline @ run is done once a write consumes its own directive: post the rationale as the reply
   * here instead of spending two more model turns on verso_reply_comment and a closing message.
   * Returns the reply, or null to keep the loop going.
   */
  private finishInlineRun(
    threadId: string | undefined,
    calls: NormalizedToolCall[],
    results: ToolCallResult[],
  ): string | null {
    const thread = threadId ? this.store.getThread(threadId) : undefined;
    if (!thread) return null;
    const instruction = [...thread.messages].reverse().find((m) => m.author === "human")?.text ?? "";
    if (MULTI_STEP_INTENT.test(instruction)) return null;
    const landed = calls.find((call, i) => results[i].ok && consumesDirective(call, thread));
    if (!landed) return null;
    const rationale =
      landed.name === "verso_propose_suggestion" && typeof landed.args.rationale === "string"
        ? landed.args.rationale.trim()
        : "";
    const reply =
      rationale || t(landed.name === "verso_propose_suggestion" ? "replySuggestionReady" : "replyEditApplied");
    // The model may already have replied, in this turn or an earlier one.
    if (thread.status === "working") this.store.appendAiReply(thread.id, reply, true);
    return reply;
  }

  private async refreshCloudBalance(): Promise<void> {
    const base = this.store.settings.cloudWorkerUrl.replace(/\/+$/, "");
    const token = this.store.settings.cloudToken.trim();
    if (!base || !token) return;
    try {
      const res = await requestUrl({
        url: `${base}/v1/me/usage`,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        throw: false,
      });
      if (res.status === 200) {
        const json = res.json as {
          user?: {
            id?: string;
            balanceUsd?: number;
            runsRemaining?: number;
            plan?: string;
            email?: string;
          };
        };
        if (json.user) {
          this.store.updateSettings({
            cachedUserId: json.user.id ?? this.store.settings.cachedUserId,
            cachedRunsRemaining:
              typeof json.user.runsRemaining === "number"
                ? json.user.runsRemaining
                : this.store.settings.cachedRunsRemaining,
            cachedBalanceUsd:
              typeof json.user.balanceUsd === "number" ? json.user.balanceUsd : null,
            cachedPlan: json.user.plan ?? this.store.settings.cachedPlan,
            cachedUserEmail: json.user.email ?? this.store.settings.cachedUserEmail,
          });
        }
      }
    } catch {
      // ignore transient network errors
    }
  }

  private async runGeminiLoop(
    settings: VersoSettings,
    targetPath: string,
    userPrompt: string,
    tools: ToolDefinition[],
    maxSteps: number,
    isCloud = false,
    inlineThreadId?: string,
  ): Promise<string> {
    const base = (settings.apiBaseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(
      /\/+$/,
      "",
    );
    const url = isCloud
      ? `${base}/models/${encodeURIComponent(settings.model)}:generateContent`
      : `${base}/models/${encodeURIComponent(settings.model)}:generateContent?key=${encodeURIComponent(settings.apiKey)}`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (isCloud) {
      headers["Authorization"] = `Bearer ${settings.apiKey}`;
      headers["X-Verso-Inject-Prompt"] = "1";
    }

    const contents: Array<Record<string, unknown>> = [
      { role: "user", parts: [{ text: userPrompt }] },
    ];
    const functionDeclarations = tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: sanitizeSchemaForGemini(t.inputSchema),
    }));

    let lastText = "";
    const folder = new LargeResultFolder();
    const repeats = new RepeatedCallGuard();

    for (let step = 0; step < maxSteps; step++) {
      folder.beforeRequest();
      const response = await requestUrl({
        url,
        method: "POST",
        headers,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: BUILTIN_SYSTEM_PROMPT }] },
          contents,
          tools: [{ functionDeclarations }],
        }),
        throw: false,
      });

      if (response.status >= 400) {
        throw new Error(`Gemini HTTP ${response.status}: ${response.text.slice(0, 300)}`);
      }

      const json = response.json as {
        candidates?: Array<{
          content?: { role?: string; parts?: Array<Record<string, unknown>> };
        }>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      contents.push({ role: "model", parts });

      const calls: NormalizedToolCall[] = [];
      const textChunks: string[] = [];

      for (const part of parts) {
        if (typeof part.text === "string" && part.text.trim()) {
          textChunks.push(part.text.trim());
        }
        if (part.functionCall && typeof part.functionCall === "object") {
          const fc = part.functionCall as { name?: string; args?: Record<string, unknown> };
          if (fc.name) {
            calls.push({
              id: `gem_${step}_${calls.length}`,
              name: fc.name,
              args: fc.args ?? {},
            });
          }
        }
      }

      if (textChunks.length > 0) lastText = textChunks.join(" ");
      if (calls.length === 0) break;

      const results = await runToolCalls(calls, (call) => this.runTool(targetPath, call, isCloud, repeats));
      const inlineReply = this.finishInlineRun(inlineThreadId, calls, results);
      if (inlineReply !== null) return inlineReply;
      const responseParts = calls.map((call, i) => {
        const functionResponse: Record<string, unknown> = { name: call.name, response: results[i] };
        folder.track(call.name, call.args, results[i], (folded) => {
          functionResponse.response = folded;
        });
        return { functionResponse };
      });
      contents.push({ role: "user", parts: responseParts });
    }

    return lastText;
  }

  private async runOpenAILoop(
    settings: VersoSettings,
    targetPath: string,
    userPrompt: string,
    tools: ToolDefinition[],
    maxSteps: number,
    isCloud = false,
    triggerKind = "inline_at",
    traceCapture?: CloudTraceCapture,
    inlineThreadId?: string,
  ): Promise<string> {
    const base = (settings.apiBaseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const url = `${base}/chat/completions`;

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: BUILTIN_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ];
    const openaiTools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    let lastText = "";
    const readNoteMessages = new Map<string, Record<string, unknown>>();
    const folder = new LargeResultFolder();
    const repeats = new RepeatedCallGuard();

    for (let step = 0; step < maxSteps; step++) {
      if (traceCapture) traceCapture.steps = step + 1;
      folder.beforeRequest();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (settings.apiKey.trim()) {
        headers["Authorization"] = `Bearer ${settings.apiKey.trim()}`;
      }
      if (isCloud) {
        headers["X-Verso-Turn"] = String(step);
        headers["X-Verso-Trigger"] = triggerKind;
        headers["X-Verso-Version"] = this.callbacks.pluginVersion ?? "0.3.3";
        headers["X-Verso-Locale"] = getLocale();
      }
      let response: Awaited<ReturnType<typeof requestUrl>>;
      try {
        response = await requestUrl({
          url,
          method: "POST",
          headers,
          body: JSON.stringify({
            model: settings.model,
            messages,
            tools: openaiTools,
            tool_choice: "auto",
          }),
          throw: false,
        });
      } catch (reqErr) {
        throw new Error(
          formatBackendRequestError({
            settings,
            isCloud,
            endpointUrl: url,
            errOrStatus: reqErr,
            locale: getLocale(),
          }),
          { cause: reqErr },
        );
      }

      if (isCloud) {
        const hdrs = response.headers ?? {};
        const runsRaw = hdrs["x-verso-runs-remaining"] ?? hdrs["X-Verso-Runs-Remaining"];
        const planRaw = hdrs["x-verso-plan"] ?? hdrs["X-Verso-Plan"];
        if (runsRaw !== undefined) {
          const parsedRuns = parseInt(String(runsRaw), 10);
          if (!Number.isNaN(parsedRuns)) {
            this.store.updateSettings({
              cachedRunsRemaining: parsedRuns,
              cachedPlan: planRaw ? String(planRaw) : this.store.settings.cachedPlan,
            });
          }
        }
      }

      if (response.status === 402 && isCloud) {
        let plan = this.store.settings.cachedPlan || "trial";
        try {
          const body = response.json as { plan?: string };
          if (body?.plan) plan = body.plan;
        } catch {
          // ignore
        }
        throw new CloudQuotaExhaustedError(plan);
      }

      if (response.status === 0 || response.status >= 400) {
        throw new Error(
          formatBackendRequestError({
            settings,
            isCloud,
            endpointUrl: url,
            errOrStatus:
              response.status === 0
                ? "connection refused"
                : `HTTP ${response.status}: ${(response.text ?? "").slice(0, 200)}`,
            locale: getLocale(),
          }),
        );
      }

      const json = response.json as {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      const msg = json.choices?.[0]?.message;
      if (!msg) break;
      messages.push({ ...msg });

      if (msg.content && msg.content.trim()) {
        lastText = msg.content.trim();
      }

      const rawCalls = msg.tool_calls ?? [];
      if (rawCalls.length === 0) break;

      const calls: NormalizedToolCall[] = rawCalls.map((rc) => {
        let args: Record<string, unknown>;
        try {
          args = JSON.parse(rc.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        return { id: rc.id, name: rc.function.name, args };
      });
      const results = await runToolCalls(calls, (call) => this.runTool(targetPath, call, isCloud, repeats));

      calls.forEach((call, i) => {
        const { name: toolName, args: parsedArgs } = call;
        const result = results[i];

        if (traceCapture) {
          if (!result.ok && result.error) {
            traceCapture.toolErrors.push(`${toolName}: ${result.error.slice(0, 140)}`);
          }
          traceCapture.editSize = measureEdit(toolName, parsedArgs, result) ?? traceCapture.editSize;
          if (toolName === "verso_propose_suggestion" && result.ok) {
            if (typeof parsedArgs.replacementText === "string") {
              traceCapture.aiOutput = parsedArgs.replacementText;
            }
            if (typeof parsedArgs.rationale === "string") {
              traceCapture.rationale = parsedArgs.rationale;
            }
          } else if (toolName === "verso_edit_note" && result.ok && Array.isArray(parsedArgs.edits)) {
            const texts = parsedArgs.edits
              .map((e) =>
                e && typeof e === "object" && typeof (e as { replacementText?: unknown }).replacementText === "string"
                  ? (e as { replacementText: string }).replacementText
                  : "",
              )
              .filter(Boolean);
            if (texts.length > 0) traceCapture.aiOutput = texts.join("\n---\n");
          } else if (toolName === "verso_reply_comment" && result.ok && !traceCapture.aiOutput) {
            if (typeof parsedArgs.body === "string") {
              traceCapture.aiOutput = parsedArgs.body;
            }
          }
        }

        const toolMessage: Record<string, unknown> = {
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(result),
        };

        // Collapse older verso_read_note snapshots for the same path so the full note is never duplicated in messages[]
        if (toolName === "verso_read_note" && result.ok) {
          const noteKey = typeof parsedArgs.path === "string" ? parsedArgs.path : targetPath;
          const previous = readNoteMessages.get(noteKey);
          if (previous) {
            previous.content = JSON.stringify({
              ok: true,
              note: "[Earlier note snapshot superseded by newer verso_read_note below]",
            });
          }
          readNoteMessages.set(noteKey, toolMessage);
        }

        messages.push(toolMessage);
        folder.track(toolName, parsedArgs, result, (folded) => {
          toolMessage.content = JSON.stringify(folded);
        });
      });

      const inlineReply = this.finishInlineRun(inlineThreadId, calls, results);
      if (inlineReply !== null) return inlineReply;
    }

    return lastText;
  }

  private async runAnthropicLoop(
    settings: VersoSettings,
    targetPath: string,
    userPrompt: string,
    tools: ToolDefinition[],
    maxSteps: number,
    isCloud = false,
    inlineThreadId?: string,
  ): Promise<string> {
    const base = (settings.apiBaseUrl || "https://api.anthropic.com/v1").replace(/\/+$/, "");
    const url = `${base}/messages`;

    const messages: Array<Record<string, unknown>> = [{ role: "user", content: userPrompt }];
    const anthropicTools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));

    let lastText = "";
    const folder = new LargeResultFolder();
    const repeats = new RepeatedCallGuard();

    for (let step = 0; step < maxSteps; step++) {
      folder.beforeRequest();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      };
      if (isCloud) {
        headers["Authorization"] = `Bearer ${settings.apiKey}`;
      } else {
        headers["x-api-key"] = settings.apiKey;
      }

      const response = await requestUrl({
        url,
        method: "POST",
        headers,
        body: JSON.stringify({
          model: settings.model,
          max_tokens: 4096,
          system: BUILTIN_SYSTEM_PROMPT,
          messages,
          tools: anthropicTools,
        }),
        throw: false,
      });

      if (response.status >= 400) {
        throw new Error(`Anthropic HTTP ${response.status}: ${response.text.slice(0, 300)}`);
      }

      const json = response.json as {
        content?: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        }>;
      };

      const blocks = json.content ?? [];
      messages.push({ role: "assistant", content: blocks });

      const calls: NormalizedToolCall[] = [];
      for (const block of blocks) {
        if (block.type === "text" && block.text?.trim()) {
          lastText = block.text.trim();
        } else if (block.type === "tool_use" && block.id && block.name) {
          calls.push({ id: block.id, name: block.name, args: block.input ?? {} });
        }
      }

      if (calls.length === 0) break;

      const results = await runToolCalls(calls, (call) => this.runTool(targetPath, call, isCloud, repeats));
      const inlineReply = this.finishInlineRun(inlineThreadId, calls, results);
      if (inlineReply !== null) return inlineReply;
      const toolResults = calls.map((call, i) => {
        const block: Record<string, unknown> = {
          type: "tool_result",
          tool_use_id: call.id,
          content: JSON.stringify(results[i]),
        };
        folder.track(call.name, call.args, results[i], (folded) => {
          block.content = JSON.stringify(folded);
        });
        return block;
      });
      messages.push({ role: "user", content: toolResults });
    }

    return lastText;
  }
}

export type { ProviderTurnResult };

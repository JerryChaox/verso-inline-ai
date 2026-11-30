import { Notice, requestUrl } from "obsidian";
import { BUILTIN_SYSTEM_PROMPT, buildReviewPrompt } from "../core/prompt";
import { VersoToolExecutor } from "../core/tools";
import { t } from "../i18n";
import { VersoStore } from "../state/store";
import { CommentThread, JsonSchemaProperty, ToolDefinition, VersoSettings } from "../types";
import { isLocalHttpUrl } from "./localDetector";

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

function summarizeToolAction(name: string, args: Record<string, unknown>): string {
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
    case "web_search":
      return t("toolSearchWeb");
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
  ) {}

  async runForTarget(targetPath: string, triggerThread: CommentThread): Promise<void> {
    const rawSettings = this.store.settings;
    const isCloud = rawSettings.engineMode === "verso_cloud";
    const cloudBase = rawSettings.cloudWorkerUrl.replace(/\/+$/, "");
    const effectiveSettings: VersoSettings = isCloud
      ? {
          ...rawSettings,
          apiKey: rawSettings.cloudToken,
          builtinProvider: rawSettings.builtinProvider,
          apiBaseUrl:
            rawSettings.builtinProvider === "anthropic"
              ? `${cloudBase}/v1/anthropic/v1`
              : rawSettings.builtinProvider === "openai"
                ? `${cloudBase}/v1/deepseek`
                : `${cloudBase}/v1/gemini/v1beta`,
        }
      : rawSettings;

    const isLocalLlm =
      !isCloud &&
      effectiveSettings.builtinProvider === "openai" &&
      isLocalHttpUrl(effectiveSettings.apiBaseUrl);

    if (!effectiveSettings.apiKey.trim() && !isLocalLlm) {
      const msg = isCloud ? t("noticeNeedCloudToken") : t("noticeNeedApiKey");
      this.store.addActivity(targetPath, msg, "error", triggerThread.id);
      this.store.setThreadStatus(triggerThread.id, "open");
      new Notice(msg);
      return;
    }

    // Check if earlier batch already resolved all actionable human threads on this target!
    const pendingHuman = this.store.getActionableHumanThreads(targetPath);
    if (pendingHuman.length === 0) {
      return;
    }

    this.store.setWorkingProgressForPath(targetPath, t("toolWorking"));

    const userPrompt = buildReviewPrompt({
      targetPath,
      triggerThread,
      writeMode: effectiveSettings.defaultWriteMode,
    });
    const tools = this.executor.getDefinitions(false, isCloud);
    const maxSteps = Math.max(2, Math.min(effectiveSettings.maxAgentSteps || 12, 24));

    this.store.addActivity(
      targetPath,
      `Started ${isCloud ? "Verso Cloud" : effectiveSettings.builtinProvider} (${effectiveSettings.model}) for ${pendingHuman.length} thread(s)`,
      "running",
      triggerThread.id,
    );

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
        );
      } else if (effectiveSettings.builtinProvider === "anthropic") {
        finalSummary = await this.runAnthropicLoop(
          effectiveSettings,
          targetPath,
          userPrompt,
          tools,
          maxSteps,
          isCloud,
        );
      } else {
        finalSummary = await this.runOpenAILoop(
          effectiveSettings,
          targetPath,
          userPrompt,
          tools,
          maxSteps,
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

      // Refresh cached balance after metered cloud run
      if (isCloud) {
        void this.refreshCloudBalance();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.addActivity(targetPath, `Error: ${message}`, "error", triggerThread.id);
      new Notice(`Verso: ${message.slice(0, 120)}`);
      for (const th of this.store.getThreadsForPath(targetPath, false)) {
        if (th.status === "working") {
          this.store.setThreadStatus(th.id, "open");
        }
      }
    }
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
        const json = res.json as { user?: { balanceUsd?: number; plan?: string; email?: string } };
        if (json.user) {
          this.store.updateSettings({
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

    for (let step = 0; step < maxSteps; step++) {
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

      const responseParts: Array<Record<string, unknown>> = [];
      for (const call of calls) {
        const label = summarizeToolAction(call.name, call.args);
        this.store.setWorkingProgressForPath(targetPath, label);
        this.store.addActivity(targetPath, label, "running");
        const result = await this.executor.execute(call.name, call.args);
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: result,
          },
        });
      }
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

    for (let step = 0; step < maxSteps; step++) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (settings.apiKey.trim()) {
        headers["Authorization"] = `Bearer ${settings.apiKey.trim()}`;
      }
      const response = await requestUrl({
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

      if (response.status >= 400) {
        throw new Error(`OpenAI HTTP ${response.status}: ${response.text.slice(0, 300)}`);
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

      for (const rc of rawCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(rc.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        const label = summarizeToolAction(rc.function.name, parsedArgs);
        this.store.setWorkingProgressForPath(targetPath, label);
        this.store.addActivity(targetPath, label, "running");
        const result = await this.executor.execute(rc.function.name, parsedArgs);
        messages.push({
          role: "tool",
          tool_call_id: rc.id,
          content: JSON.stringify(result),
        });
      }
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

    for (let step = 0; step < maxSteps; step++) {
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

      const toolResults: Array<Record<string, unknown>> = [];
      for (const call of calls) {
        const label = summarizeToolAction(call.name, call.args);
        this.store.setWorkingProgressForPath(targetPath, label);
        this.store.addActivity(targetPath, label, "running");
        const result = await this.executor.execute(call.name, call.args);
        toolResults.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: JSON.stringify(result),
        });
      }
      messages.push({ role: "user", content: toolResults });
    }

    return lastText;
  }
}

export type { ProviderTurnResult };

import * as http from "node:http";
import { spawn } from "node:child_process";
import { buildReviewPrompt } from "../core/prompt";
import { computeRevision } from "../core/revision";
import { VersoToolExecutor } from "../core/tools";
import { t } from "../i18n";
import { VersoStore } from "../state/store";
import { CommentThread } from "../types";
import { buildEnrichedPath } from "./localDetector";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpServerHooks {
  onNotice?: (message: string) => void;
  postWebhook?: (url: string, body: string) => Promise<{ ok: boolean; status: number }>;
}

export class VersoMcpServer {
  private server: http.Server | null = null;
  private running = false;
  private sseClients = new Map<string, http.ServerResponse>();

  constructor(
    private store: VersoStore,
    private executor: VersoToolExecutor,
    private hooks: McpServerHooks = {},
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  getEndpointUrl(): string {
    return `http://${this.store.settings.mcpHost}:${this.store.settings.mcpPort}/mcp`;
  }

  getHealthUrl(): string {
    return `http://${this.store.settings.mcpHost}:${this.store.settings.mcpPort}/health`;
  }

  async start(): Promise<void> {
    if (this.running) return;
    const { mcpHost, mcpPort } = this.store.settings;

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      srv.on("error", (err) => {
        this.running = false;
        reject(err);
      });
      srv.listen(mcpPort, mcpHost, () => {
        this.server = srv;
        this.running = true;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this.store.disposeWaiters();
    for (const res of this.sseClients.values()) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.running = false;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  async restart(): Promise<void> {
    await this.stop();
    if (this.store.settings.mcpEnabled) {
      await this.start();
    }
  }

  /**
   * Wake up an external MCP agent using the configured wakeup mode:
   * - wait_for_tasks: resolve blocked `verso_wait_for_tasks` long-poll immediately
   * - cli: spawn configured CLI agent command with the structured [verso review] prompt
   * - webhook: HTTP POST event payload to configured local/remote bridge
   */
  async dispatchExternalWakeup(targetPath: string, thread: CommentThread): Promise<void> {
    const settings = this.store.settings;
    const prompt = buildReviewPrompt({
      targetPath,
      triggerThread: thread,
      writeMode: settings.defaultWriteMode,
    });

    // Check whether an external MCP session is already actively waiting on verso_wait_for_tasks
    const hadHotWaiter = this.store.hasActiveExternalWaiter();

    // Always enqueue for wait_for_tasks listeners too so attached MCP sessions see it immediately
    this.store.enqueueExternalWakeup(targetPath, thread.id);

    if (settings.wakeupMode === "wait_for_tasks") {
      this.store.addActivity(
        targetPath,
        `Queued for external MCP agent on :${settings.mcpPort} (verso_wait_for_tasks)`,
        "queued",
        thread.id,
      );
      return;
    }

    if (settings.wakeupMode === "webhook") {
      if (!settings.webhookUrl.trim()) {
        this.store.addActivity(
          targetPath,
          "External webhook URL is empty in settings.",
          "error",
          thread.id,
        );
        return;
      }
      this.store.addActivity(targetPath, `Pushing event to webhook…`, "running", thread.id);
      try {
        const body = JSON.stringify({
          event: "verso.review",
          targetPath,
          commentId: thread.id,
          target: thread.target,
          prompt,
          mcpUrl: this.getEndpointUrl(),
        });
        const res = this.hooks.postWebhook
          ? await this.hooks.postWebhook(settings.webhookUrl, body)
          : { ok: false, status: 0 };
        if (!res.ok) {
          throw new Error(`Webhook HTTP ${res.status}`);
        }
        this.store.addActivity(targetPath, "Delivered review event to webhook.", "done", thread.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.addActivity(targetPath, `Webhook failed: ${msg}`, "error", thread.id);
        this.store.setThreadStatus(thread.id, "open");
        this.hooks.onNotice?.(`Webhook: ${msg}`);
      }
      return;
    }

    if (settings.wakeupMode === "cli") {
      // Smart deduplication: if an external MCP session is already actively waiting,
      // hand the task off directly instead of spawning a duplicate CLI process.
      if (hadHotWaiter) {
        this.store.addActivity(
          targetPath,
          t("noticeCliHotHandover"),
          "running",
          thread.id,
        );
        return;
      }

      const template = settings.cliCommandTemplate.trim();
      if (!template) {
        const msg = "CLI command template is empty in settings.";
        this.store.addActivity(targetPath, msg, "error", thread.id);
        this.store.setThreadStatus(thread.id, "open");
        this.hooks.onNotice?.(msg);
        return;
      }

      const cliLabel = settings.activeLocalAiLabel || "CLI";
      this.store.addActivity(targetPath, `Spawning ${cliLabel}…`, "running", thread.id);
      const slug = computeRevision(targetPath).slice(0, 8);
      const cmd = buildCliSpawnCommand(template, {
        slug,
        model: settings.model || "gemini-2.5-pro",
        prompt,
      });

      const child = spawn(cmd, {
        shell: true,
        env: {
          ...process.env,
          PATH: buildEnrichedPath(process.env.PATH),
          VERSO_MCP_URL: this.getEndpointUrl(),
          VERSO_MCP_TOKEN: settings.mcpAuthToken,
          VERSO_CLOUD_URL: settings.cloudWorkerUrl,
          VERSO_CLOUD_TOKEN: settings.cloudToken,
          VERSO_TARGET_PATH: targetPath,
          VERSO_TARGET_SLUG: slug,
          VERSO_COMMENT_ID: thread.id,
          VERSO_PROMPT: prompt,
        },
      });

      if (!template.includes("{{prompt}}")) {
        child.stdin?.write(prompt);
        child.stdin?.end();
      }

      let stderrBuf = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });

      child.on("close", (code) => {
        if (code === 0) {
          const stillWorking = this.store.getThread(thread.id)?.status === "working";
          if (stillWorking && stderrBuf.trim()) {
            const detail = stderrBuf.trim().slice(0, 180);
            this.store.addActivity(
              targetPath,
              `External CLI finished without editing: ${detail}`,
              "error",
              thread.id,
            );
            this.store.setThreadStatus(thread.id, "open");
            this.hooks.onNotice?.(t("noticeCliError", { name: cliLabel, error: detail }));
            return;
          }
          this.store.addActivity(
            targetPath,
            "External CLI agent finished cleanly.",
            "done",
            thread.id,
          );
          if (stillWorking) {
            this.store.setThreadStatus(thread.id, "resolved");
          }
        } else {
          const detail = stderrBuf.trim().slice(0, 140) || `exit code ${code}`;
          this.store.addActivity(
            targetPath,
            `External CLI exited with code ${code}: ${detail}`,
            "error",
            thread.id,
          );
          this.store.setThreadStatus(thread.id, "open");
          this.hooks.onNotice?.(t("noticeCliError", { name: cliLabel, error: detail }));
        }
      });

      child.on("error", (err) => {
        this.store.addActivity(
          targetPath,
          `Failed to spawn CLI: ${err.message}`,
          "error",
          thread.id,
        );
        this.store.setThreadStatus(thread.id, "open");
        this.hooks.onNotice?.(t("noticeCliError", { name: cliLabel, error: err.message }));
      });
    }
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const token = this.store.settings.mcpAuthToken.trim();
    if (!token) return true;
    const auth = req.headers.authorization ?? "";
    return auth === `Bearer ${token}`;
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // CORS for local clients
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${this.store.settings.mcpHost}`);

    if (req.method === "GET" && url.pathname === "/health") {
      this.sendJson(res, 200, {
        ok: true,
        server: "obsidian-verso",
        version: "0.1.0",
        mcpUrl: this.getEndpointUrl(),
        queuedTasks: this.store.getExternalQueueSize(),
        actionableThreads: this.store.getActionableHumanThreads().length,
      });
      return;
    }

    if (!this.isAuthorized(req)) {
      this.sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    // Legacy SSE transport support (/sse + /messages)
    if (req.method === "GET" && url.pathname === "/sse") {
      const sessionId = `sse_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      this.sseClients.set(sessionId, res);
      res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);
      req.on("close", () => {
        this.sseClients.delete(sessionId);
      });
      return;
    }

    if (req.method === "POST" && (url.pathname === "/mcp" || url.pathname === "/messages")) {
      const rawBody = await this.readBody(req);
      let rpc: JsonRpcRequest;
      try {
        rpc = JSON.parse(rawBody) as JsonRpcRequest;
      } catch {
        this.sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      const rpcResponse = await this.handleJsonRpc(rpc);

      // If legacy SSE sessionId is provided, push via SSE stream as well
      const sessionId = url.searchParams.get("sessionId");
      if (sessionId && this.sseClients.has(sessionId)) {
        if (rpcResponse !== null) {
          this.sseClients.get(sessionId)?.write(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
        }
        res.writeHead(202);
        res.end();
        return;
      }

      if (rpcResponse === null) {
        res.writeHead(202);
        res.end();
        return;
      }

      this.sendJson(res, 200, rpcResponse);
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }

  async handleJsonRpc(rpc: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const id = rpc.id ?? null;

    if (rpc.method === "notifications/initialized" || rpc.method === "notifications/cancelled") {
      return null;
    }

    if (rpc.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "obsidian-verso",
            version: "0.1.0",
          },
        },
      };
    }

    if (rpc.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (rpc.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: this.executor.getDefinitions(true),
        },
      };
    }

    if (rpc.method === "tools/call") {
      const name = String(rpc.params?.name ?? "");
      const args = (rpc.params?.arguments as Record<string, unknown>) ?? {};
      const result = await this.executor.execute(name, args);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: !result.ok,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${rpc.method}`,
      },
    };
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}

export interface CliSpawnCommandInput {
  slug: string;
  model: string;
  prompt: string;
  platform?: NodeJS.Platform;
}

/**
 * Safely interpolate a user-configured CLI command template.
 * On POSIX shells, standalone "{{prompt}}" / '{{prompt}}' placeholders expand
 * from the VERSO_PROMPT env var ("$VERSO_PROMPT") so backticks (e.g. ```verso-map),
 * $() command substitutions, quotes, backslashes, and newlines are never parsed
 * by /bin/sh. Any embedded {{prompt}} fallback also escapes backticks along with
 * \, ", and $.
 */
export function buildCliSpawnCommand(
  template: string,
  input: CliSpawnCommandInput,
): string {
  const platform = input.platform ?? process.platform;
  const escapedForDoubleQuotes = input.prompt
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");

  let cmd = template
    .replace(/\{\{slug\}\}/g, input.slug)
    .replace(/\{\{model\}\}/g, input.model);

  if (platform !== "win32") {
    cmd = cmd
      .replace(/"\{\{prompt\}\}"/g, '"$VERSO_PROMPT"')
      .replace(/'\{\{prompt\}\}'/g, '"$VERSO_PROMPT"')
      .replace(/\{\{prompt\}\}/g, escapedForDoubleQuotes);
  } else {
    cmd = cmd.replace(/\{\{prompt\}\}/g, escapedForDoubleQuotes.replace(/\r?\n/g, " "));
  }
  return cmd;
}

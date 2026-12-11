import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { buildReviewPrompt } from "../core/prompt";
import { computeRevision } from "../core/revision";
import { VersoToolExecutor } from "../core/tools";
import { t } from "../i18n";
import { VersoStore } from "../state/store";
import { CommentThread, DEFAULT_VERSO_CLOUD_URL, VersoSettings } from "../types";
import { buildEnrichedPath, cliAgentForTemplate, templateRunsCli } from "./localDetector";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpServerHooks {
  /** Vault root on disk: spawned CLI agents run here so vault-relative paths resolve and reads stay scoped. */
  vaultPath?: string;
  onNotice?: (message: string) => void;
  postWebhook?: (url: string, body: string) => Promise<{ ok: boolean; status: number }>;
}

export class VersoMcpServer {
  private server: http.Server | null = null;
  private running = false;
  private sseClients = new Map<string, http.ServerResponse>();
  private lastClientRequestAt = 0;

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
      this.store.setThreadProgress(
        thread.id,
        t(hadHotWaiter ? "progressMcpPickedUp" : "progressWaitingMcp"),
      );
      this.store.addActivity(
        targetPath,
        `Queued for external MCP agent on :${settings.mcpPort} (verso_wait_for_tasks)`,
        "queued",
        thread.id,
      );
      if (!hadHotWaiter && !this.hasRecentClient()) {
        this.hooks.onNotice?.(t("noticeNoMcpClient", { port: settings.mcpPort }));
      }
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
        this.store.markThreadFailed(thread.id, `Webhook: ${msg}`);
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
        this.store.markThreadFailed(thread.id, msg);
        this.hooks.onNotice?.(msg);
        return;
      }

      const cliLabel = settings.activeLocalAiLabel || cliAgentForTemplate(template)?.name || "CLI";
      // The paid Verso Cloud credential reaches only a CLI that is wired to use it.
      const { claude: claudeCloud, codex: codexCloud, codexUrlRejected } = cloudMcpMounts(settings);
      if (codexUrlRejected) {
        this.store.addActivity(targetPath, t("activityCloudMcpUrlRejected"), "info", thread.id);
      }
      const slug = computeRevision(targetPath).slice(0, 8);
      const fail = (logLine: string, detail: string) => {
        this.store.addActivity(targetPath, logLine, "error", thread.id);
        this.store.markThreadFailed(thread.id, detail);
        this.hooks.onNotice?.(t("noticeCliError", { name: cliLabel, error: detail }));
      };

      // cmd.exe mangles the JSON's double quotes, so Windows gets --mcp-config as a file path; so does any run
      // carrying the paid Cloud token, which must not show up in the process list (`ps`, /proc/<pid>/cmdline).
      let mcpConfigPath: string | undefined;
      const removeMcpConfig = () => {
        // Antivirus or the indexer can hold the file on Windows (EBUSY); the thread must still settle.
        try {
          if (mcpConfigPath) fs.rmSync(mcpConfigPath, { force: true });
        } catch {
          // left for removeStaleMcpConfigs on the next load
        }
      };
      const mcpConfigJson = this.buildMcpConfigJson(claudeCloud);
      let cmd: string;
      try {
        if (template.includes("{{mcpConfig}}") && (process.platform === "win32" || claudeCloud)) {
          mcpConfigPath = path.join(os.tmpdir(), `${MCP_CONFIG_PREFIX}${crypto.randomBytes(8).toString("hex")}.json`);
          fs.writeFileSync(mcpConfigPath, mcpConfigJson, { mode: 0o600, flag: "wx" });
        }
        const runTemplate = codexCloud
          ? withCodexCloudMcp(template, codexCloud.url)
          : claudeCloud
            ? withClaudeCloudTools(template)
            : template;
        cmd = buildCliSpawnCommand(runTemplate, {
          slug,
          model: settings.model || "gemini-2.5-pro",
          prompt,
          mcpUrl: this.getEndpointUrl(),
          mcpConfigPath,
        });
      } catch (err) {
        removeMcpConfig();
        this.store.removeExternalWakeups(thread.id);
        const msg = err instanceof Error ? err.message : String(err);
        fail(`Failed to start CLI: ${msg}`, msg);
        return;
      }
      this.store.addActivity(
        targetPath,
        claudeCloud || codexCloud ? `Spawning ${cliLabel} + Verso Cloud research MCP…` : `Spawning ${cliLabel}…`,
        "running",
        thread.id,
      );
      const promptViaArgs = template.includes("{{prompt}}");
      const token = settings.mcpAuthToken.trim();
      const runsPi =
        settings.activeLocalAi === "pi" || settings.preferPiAgentOnCloud || templateRunsCli(template, "pi");
      const runsGemini = settings.activeLocalAi === "gemini" || templateRunsCli(template, "gemini");

      const child = spawn(cmd, {
        shell: true,
        windowsHide: true,
        // An open-but-silent stdin makes `claude -p` wait 3s and warn; close it when the prompt is an arg.
        stdio: [promptViaArgs ? "ignore" : "pipe", "pipe", "pipe"],
        cwd: this.hooks.vaultPath,
        env: {
          ...process.env,
          PATH: buildEnrichedPath(process.env.PATH),
          VERSO_MCP_URL: this.getEndpointUrl(),
          VERSO_MCP_TOKEN: settings.mcpAuthToken,
          VERSO_MCP_AUTHORIZATION: token ? `Bearer ${token}` : "",
          VERSO_MCP_CONFIG: mcpConfigJson,
          VERSO_MCP_CONFIG_PATH: mcpConfigPath,
          // A paid credential: only Pi, which can route its model calls through Verso Cloud, gets it.
          ...(runsPi
            ? { VERSO_CLOUD_URL: settings.cloudWorkerUrl, VERSO_CLOUD_TOKEN: settings.cloudToken }
            : { VERSO_CLOUD_URL: undefined, VERSO_CLOUD_TOKEN: undefined }),
          VERSO_CLOUD_AUTHORIZATION: codexCloud ? `Bearer ${codexCloud.token}` : undefined,
          // Gemini CLI refuses to run headless in a folder it was never told to trust (the vault).
          GEMINI_CLI_TRUST_WORKSPACE: runsGemini ? "true" : undefined,
          VERSO_TARGET_PATH: targetPath,
          VERSO_TARGET_SLUG: slug,
          VERSO_COMMENT_ID: thread.id,
          VERSO_PROMPT: prompt,
          VERSO_VAULT_PATH: this.hooks.vaultPath ?? "",
        },
      });

      if (!promptViaArgs) {
        // A CLI that exits before reading stdin (bad flag, auth) must not crash the plugin with EPIPE.
        child.stdin?.on("error", () => {});
        child.stdin?.end(prompt);
      }

      const stdout = new BoundedOutput();
      const stderr = new BoundedOutput();
      child.stdout?.on("data", (chunk: Buffer) => stdout.append(chunk.toString("utf8")));
      child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk.toString("utf8")));

      let settled = false;
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        removeMcpConfig();
        // The CLI owned this task; never leave it queued for wait_for_tasks clients.
        this.store.removeExternalWakeups(thread.id);
        const current = this.store.getThread(thread.id);
        const stillWorking = current?.status === "working";

        if (code !== 0) {
          const { detail, full } = summarizeCliOutput({ stdout: stdout.toString(), stderr: stderr.toString(), prompt });
          fail(`External CLI exited with code ${code}: ${full || "(no output)"}`, detail || `exit code ${code}`);
          return;
        }

        if (stillWorking) {
          const leftSuggestion = this.store.suggestions.some((sg) => sg.commentId === thread.id);
          const { detail, full } = summarizeCliOutput({ stdout: stdout.toString(), stderr: stderr.toString(), prompt });
          if (!leftSuggestion && full) {
            fail(`External CLI finished without replying: ${full}`, t("cliFinishedWithoutReply", { output: detail }));
            return;
          }
          this.store.setThreadStatus(thread.id, "resolved");
        }
        this.store.addActivity(targetPath, "External CLI agent finished cleanly.", "done", thread.id);
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        removeMcpConfig();
        this.store.removeExternalWakeups(thread.id);
        fail(`Failed to spawn CLI: ${err.message}`, err.message);
      });
    }
  }

  /** Claude Code `--mcp-config` payload: this server (with auth when configured), plus the opt-in Verso Cloud one. */
  buildMcpConfigJson(cloud = resolveCloudResearchMcp(this.store.settings)): string {
    const token = this.store.settings.mcpAuthToken.trim();
    return JSON.stringify({
      mcpServers: {
        "obsidian-verso": {
          type: "http",
          url: this.getEndpointUrl(),
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        },
        ...(cloud
          ? { "verso-cloud": { type: "http", url: cloud.url, headers: { Authorization: `Bearer ${cloud.token}` } } }
          : {}),
      },
    });
  }

  private hasRecentClient(): boolean {
    return Date.now() - this.lastClientRequestAt < RECENT_CLIENT_WINDOW_MS;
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
      this.lastClientRequestAt = Date.now();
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
      const name = typeof rpc.params?.name === "string" ? rpc.params.name : "";
      const args = (rpc.params?.arguments as Record<string, unknown>) ?? {};
      const result = await this.executor.execute(name, args);
      if (name === "verso_wait_for_tasks" && result.ok) {
        const tasks = (result.data as { tasks?: Array<{ commentId: string }> }).tasks ?? [];
        for (const task of tasks) {
          this.store.setThreadProgress(task.commentId, t("progressMcpPickedUp"));
        }
      }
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

const MCP_CONFIG_PREFIX = "verso-mcp-";

export interface CloudResearchMcp {
  url: string;
  token: string;
}

/** The Verso Cloud research MCP for local CLI runs: off unless the user opted in and has a token. */
export function resolveCloudResearchMcp(settings: VersoSettings): CloudResearchMcp | null {
  const token = settings.cloudToken.trim();
  const url = cloudMcpUrl(settings);
  if (!settings.attachCloudResearchMcp || !token || !url) return null;
  return { url, token };
}

export function cloudBaseUrl(settings: VersoSettings): string {
  return (settings.cloudWorkerUrl.trim() || DEFAULT_VERSO_CLOUD_URL).replace(/\/+$/, "");
}

/** `<cloud>/mcp`, keeping any base path and dropping a query or fragment from a custom Cloud URL. */
export function cloudMcpUrl(settings: VersoSettings): string | null {
  try {
    const url = new URL(cloudBaseUrl(settings));
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/mcp`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export interface CloudMcpMounts {
  claude: CloudResearchMcp | null;
  codex: CloudResearchMcp | null;
  /** A Codex run would mount it, but the Cloud URL is not safe to put on a command line. */
  codexUrlRejected: boolean;
}

/** Where the next CLI run mounts Verso Cloud: a `{{mcpConfig}}` (Claude Code) template, or `codex exec`. */
export function cloudMcpMounts(settings: VersoSettings): CloudMcpMounts {
  const cloud = resolveCloudResearchMcp(settings);
  const template = settings.cliCommandTemplate.trim();
  if (!cloud || settings.wakeupMode !== "cli") return { claude: null, codex: null, codexUrlRejected: false };
  const codexRun = templateRunsCli(template, "codex") && CODEX_EXEC.test(template);
  const urlSafe = SHELL_SAFE_URL.test(cloud.url);
  return {
    claude: template.includes("{{mcpConfig}}") ? cloud : null,
    codex: codexRun && urlSafe ? cloud : null,
    codexUrlRejected: codexRun && !urlSafe,
  };
}

/** The `exec` subcommand right after the executable, never an "exec" inside a quoted path. */
const CODEX_EXEC = /^(\s*(?:"[^"]*"|\S+))(\s+exec)(?=\s|$)/;

/** Characters that mean the same to /bin/sh and cmd.exe unquoted (no `%`, `&`, `$`, quotes or spaces). */
const SHELL_SAFE_URL = /^https?:\/\/[A-Za-z0-9._:[\]-]+(\/[A-Za-z0-9._~/-]*)?$/;

/** `--allowedTools` or `--allowed-tools`, then a space or `=`, then a quoted list or an unquoted one. */
const ALLOWED_TOOLS = /(--(?:allowedTools|allowed-tools)(?:\s+|=))(?:(["'])([^"']*)\2|([^\s"'-][^\s"']*))/;

/**
 * Pre-approves Verso Cloud's tools in a Claude template whose `--allowedTools` predates them (a customized one).
 * An unquoted list comes back double-quoted, so `*` cannot glob under /bin/sh (cmd.exe takes it too).
 */
export function withClaudeCloudTools(template: string): string {
  return template.replace(
    ALLOWED_TOOLS,
    (all: string, flag: string, quote: string | undefined, quoted: string | undefined, bare: string | undefined) => {
      const list = quoted ?? bare ?? "";
      if (list.includes("mcp__verso-cloud__")) return all;
      const q = quote ?? '"';
      return `${flag}${q}${list ? `${list},` : ""}mcp__verso-cloud__*${q}`;
    },
  );
}

/**
 * Mounts Verso Cloud into one `codex exec` run with `-c` overrides. The bearer token is read from
 * VERSO_CLOUD_AUTHORIZATION, never put on the command line.
 */
export function withCodexCloudMcp(template: string, mcpUrl: string): string {
  if (!SHELL_SAFE_URL.test(mcpUrl)) {
    throw new Error(`Verso Cloud URL is not a plain http(s) URL: ${mcpUrl}`);
  }
  const overrides = [
    `mcp_servers.verso-cloud.url=${mcpUrl}`,
    "mcp_servers.verso-cloud.env_http_headers.Authorization=VERSO_CLOUD_AUTHORIZATION",
    "mcp_servers.verso-cloud.default_tools_approval_mode=approve",
  ].map((kv) => `-c ${kv}`);
  return template.replace(CODEX_EXEC, `$1$2 ${overrides.join(" ")}`);
}

/** Removes `--mcp-config` temp files (they hold the MCP token) left by a quit or a failed cleanup. */
export function removeStaleMcpConfigs(dir = os.tmpdir(), olderThanMs = 60_000): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(MCP_CONFIG_PREFIX) || !name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      try {
        if (Date.now() - fs.statSync(file).mtimeMs >= olderThanMs) fs.rmSync(file, { force: true });
      } catch {
        // still held open; try again next time
      }
    }
  } catch {
    // unreadable temp dir: nothing we can clean
  }
}

export interface CliSpawnCommandInput {
  slug: string;
  model: string;
  prompt: string;
  mcpUrl?: string;
  /**
   * Temp file holding the `{{mcpConfig}}` JSON, on Windows and for runs carrying the Cloud token. On POSIX it is
   * reached through $VERSO_MCP_CONFIG_PATH; without it the shell expands $VERSO_MCP_CONFIG (the JSON itself).
   */
  mcpConfigPath?: string;
  platform?: NodeJS.Platform;
}

/** cmd.exe rejects longer command lines; leave headroom for the npm .cmd shim that re-expands them. */
const WIN_CMD_MAX = 8000;

/**
 * Safely interpolate a user-configured CLI command template. Default templates feed the prompt
 * on stdin; these rules cover custom templates that still put `{{prompt}}` on the command line.
 * On POSIX shells, standalone "{{prompt}}" / '{{prompt}}' placeholders expand
 * from the VERSO_PROMPT env var ("$VERSO_PROMPT") so backticks (e.g. ```verso-map),
 * $() command substitutions, quotes, backslashes, and newlines are never parsed
 * by /bin/sh. Any embedded {{prompt}} fallback also escapes backticks along with
 * \, ", and $.
 * cmd.exe has no reliable escaping inside quotes, so on Windows the prompt is flattened to
 * one line with `"` and `%` replaced, keeping it inside its quotes and out of %VAR% expansion.
 */
export function buildCliSpawnCommand(
  template: string,
  input: CliSpawnCommandInput,
): string {
  const platform = input.platform ?? process.platform;
  let cmd = template
    .replace(/\{\{slug\}\}/g, input.slug)
    .replace(/\{\{model\}\}/g, input.model)
    .replace(/\{\{mcpUrl\}\}/g, input.mcpUrl ?? "");

  if (platform !== "win32") {
    const escapedForDoubleQuotes = input.prompt
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\$/g, "\\$")
      .replace(/`/g, "\\`");
    return cmd
      .replace(/"\{\{mcpConfig\}\}"/g, input.mcpConfigPath ? '"$VERSO_MCP_CONFIG_PATH"' : '"$VERSO_MCP_CONFIG"')
      .replace(/"\{\{prompt\}\}"/g, '"$VERSO_PROMPT"')
      .replace(/'\{\{prompt\}\}'/g, '"$VERSO_PROMPT"')
      .replace(/\{\{prompt\}\}/g, () => escapedForDoubleQuotes);
  }

  const cmdSafePrompt = input.prompt
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/"/g, "'")
    .replace(/%/g, "\uFF05")
    .replace(/\\+$/, "");
  cmd = cmd
    .replace(/\{\{mcpConfig\}\}/g, () => input.mcpConfigPath ?? "")
    .replace(/\{\{prompt\}\}/g, () => cmdSafePrompt);
  if (cmd.length > WIN_CMD_MAX) {
    throw new Error(
      `Command is ${cmd.length} characters, over the Windows limit. Use a CLI template that reads the prompt from stdin (no {{prompt}}).`,
    );
  }
  return cmd;
}

const RECENT_CLIENT_WINDOW_MS = 2 * 60_000;

/** Keeps the head and tail of a stream so a chatty CLI cannot grow memory without bound. */
export class BoundedOutput {
  private head = "";
  private tail = "";
  private dropped = false;

  constructor(private limit = 16_384) {}

  append(chunk: string): void {
    const half = this.limit / 2;
    if (this.head.length < half) {
      const take = chunk.slice(0, half - this.head.length);
      this.head += take;
      chunk = chunk.slice(take.length);
    }
    if (!chunk) return;
    this.tail += chunk;
    if (this.tail.length > half) {
      this.tail = this.tail.slice(-half);
      this.dropped = true;
    }
  }

  toString(): string {
    return this.dropped ? `${this.head}\n…\n${this.tail}` : this.head + this.tail;
  }
}

const CLI_NOISE_LINES = [
  /^Reading additional input from stdin/i,
  /^warning: no stdin data received/i,
  /^\(node:\d+\) \w*warning/i,
  /^\(use `node --trace-/i,
  /^hook: /,
  /^mcp: \S+ (started|\(completed\))$/,
  /^(codex|thinking|exec|tokens used|[\d,]+)$/,
  /^ERROR: Reconnecting\.\.\. \d+\/\d+$/,
  /codex_api::endpoint::responses_websocket/,
  // A stale models cache that Codex refetches by itself (a newer Codex on the machine wrote it)
  /codex_models_manager::manager: failed to load models cache/,
  /^\d{4}-\d\d-\d\dT\S+\s+(TRACE|DEBUG|INFO)\b/,
  // Other MCP servers from the user's own config failing to start are not our concern
  /^\d{4}-\d\d-\d\dT\S+\s+WARN\b(?!.*server_name="obsidian-verso")/,
  /^at\s+(?:.+?\s+\()?\S+:\d+:\d+\)?(?:\s*\{)?$/,
];
const CLI_ERROR_LINE =
  /\b(error|fatal|failed|refused|unauthori[sz]ed|forbidden|denied|invalid|not found|not recognized|not supported|not inside a trusted|not running in a trusted|quota|rate.?limit|exceeded|timed? ?out|ENOENT|EACCES|401|403|404|429|5\d\d)\b/i;
const MCP_CLUE_LINE = /MCP server unavailable|MCP tool call (cancelled|requires approval)/;
// eslint-disable-next-line no-control-regex -- ANSI colour codes are what we strip
const ANSI = /\x1b\[[0-9;]*m/g;

export interface CliSummary {
  /** One line for the error pill and feedback: the real cause, plus a hint when one helps. */
  detail: string;
  /** Denoised output for the activity log, keeping the tail where CLIs print their failure. */
  full: string;
}

/**
 * Turns agent CLI output into something a user can act on. Drops Codex's startup banner and its
 * echo of our prompt (it carries the user's note text, so it must never reach feedback), JS stacks,
 * object dumps and retry chatter. The headline is short stdout when there is one (`claude -p` and
 * similar print their final error there), otherwise the last error-looking line, since CLIs print
 * their real failure last; the first error or an MCP hint rides along when it differs.
 */
export function summarizeCliOutput(output: { stdout: string; stderr: string; prompt?: string }): CliSummary {
  const promptLines = new Set(
    (output.prompt ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
  );
  const stdout = denoiseCliLines(output.stdout, promptLines);
  const lines = [...stdout, ...denoiseCliLines(output.stderr, promptLines)];
  const stdoutText = stdout.join("\n");

  const errors = lines.filter((line) => CLI_ERROR_LINE.test(line));
  const headline =
    stdoutText && stdoutText.length <= 500 ? stdoutText : (errors[errors.length - 1] ?? lines[lines.length - 1] ?? "");
  const extra = [errors[0], lines.find((line) => MCP_CLUE_LINE.test(line))].find(
    (line) => line && !headline.includes(line),
  );
  const fullText = lines.join("\n");
  return {
    detail: extra ? `${truncate(headline, 220)} · ${truncate(extra, 80)}` : truncate(headline, 300),
    full: fullText.length <= 2000 ? fullText : `…${fullText.slice(-1999)}`,
  };
}

function denoiseCliLines(text: string, promptLines: Set<string>, skipDumps = true): string[] {
  const kept: string[] = [];
  let skip: "banner" | "echo" | "approval" | null = null;
  let bannerSeen = false;
  let bannerRules = 0;
  let dumpDepth = 0;
  for (const raw of text.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!bannerSeen && skip === null && /^OpenAI Codex v\d/.test(line) && !promptLines.has(line)) {
      skip = "banner";
      bannerSeen = true;
      continue;
    }
    if (skip === "banner") {
      if (/^-{4,}$/.test(line) && ++bannerRules === 2) skip = "echo";
      continue;
    }
    if (skip === "echo") {
      // Codex prints "user" and then our prompt verbatim; it ends at the first line Codex writes itself.
      if (line === "user" || promptLines.has(line) || !line) continue;
      if (!/^(codex|thinking|exec|tokens used)$|^(mcp:|hook:|warning:|ERROR)|^\d{4}-\d\d-\d\dT/i.test(line)) continue;
      skip = null;
    }
    if (/^WARNING: This thread is configured to ask a human/.test(line)) {
      skip = "approval";
      continue;
    }
    if (skip === "approval") {
      if (line.startsWith("- ")) continue;
      skip = null;
    }
    if (!line || promptLines.has(line)) continue;
    // A failure line or a fresh log record always ends an object dump, balanced or not.
    if (/^(ERROR|Error|error|fatal)\b|^\d{4}-\d\d-\d\dT|^…$/.test(line)) dumpDepth = 0;
    if (skipDumps && (dumpDepth > 0 || /[{[]$/.test(line))) {
      dumpDepth = Math.max(0, dumpDepth + (line.match(/[{[]/g)?.length ?? 0) - (line.match(/[}\]]/g)?.length ?? 0));
      if (!CLI_ERROR_LINE.test(line) || dumpDepth > 0) continue;
    }
    if (CLI_NOISE_LINES.some((re) => re.test(line))) continue;
    const readable = readableCliLine(line);
    if (kept[kept.length - 1] !== readable) kept.push(readable);
  }
  // An unclosed "{" swallowed everything after it: it was not a dump.
  return skipDumps && dumpDepth > 0 ? denoiseCliLines(text, promptLines, false) : kept;
}

/** `2026-…Z ERROR x: msg` → `ERROR x: msg`; `ERROR: {"error":{"message":"…"}}` → `ERROR: …`. */
function readableCliLine(line: string): string {
  const stripped = line.replace(/^\d{4}-\d\d-\d\dT\S+Z\s+/, "");
  const json = stripped.match(/^(ERROR:?\s*)(\{.*\})$/);
  if (!json) return stripped;
  try {
    const body = JSON.parse(json[2]) as { message?: unknown; error?: { message?: unknown } };
    const message = body.error?.message ?? body.message;
    return typeof message === "string" ? `${json[1]}${message}` : stripped;
  } catch {
    return stripped;
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

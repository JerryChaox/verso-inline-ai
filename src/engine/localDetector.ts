import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DetectedCliAgent, DetectedHttpService, LocalScanResult } from "../types";

export interface HttpProbeResponse {
  status: number;
  json: unknown;
}

export type HttpProbeFn = (url: string) => Promise<HttpProbeResponse | null>;

export interface CliRegistrationResult {
  ok: boolean;
  commandTemplate: string;
  detail: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
  modelCount?: number;
}

const CLI_DEFS: Array<{ id: DetectedCliAgent["id"]; name: string; bin: string }> = [
  { id: "agy", name: "Antigravity CLI", bin: "agy" },
  { id: "claude", name: "Claude Code", bin: "claude" },
  { id: "codex", name: "Codex CLI", bin: "codex" },
  { id: "gemini", name: "Gemini CLI", bin: "gemini" },
  { id: "pi", name: "Pi Agent", bin: "pi" },
];

/**
 * Returns true if the URL points to a local loopback interface (Ollama, LM Studio, etc.)
 * where no API key is required.
 */
export function isLocalHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Build a PATH string that includes standard Homebrew / npm / nvm / volta / local bin folders
 * so GUI-launched Obsidian on macOS/Linux can locate user-installed CLI tools and Node runtimes.
 */
export function buildEnrichedPath(basePath = process.env.PATH ?? ""): string {
  const home = os.homedir();
  const sep = process.platform === "win32" ? ";" : ":";
  const candidates: string[] = basePath ? basePath.split(sep).filter(Boolean) : [];

  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    candidates.push(
      path.join(appData, "npm"),
      // Claude Code's native installer, uv and pipx
      path.join(home, ".local", "bin"),
      path.join(localAppData, "Volta", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
    );
  } else {
    candidates.push(
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      path.join(home, ".local", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
      "/usr/bin",
      "/bin",
    );

    // Pick up nvm node versions if present (newest first)
    const nvmDir = path.join(home, ".nvm", "versions", "node");
    try {
      if (fs.existsSync(nvmDir)) {
        const versions = fs.readdirSync(nvmDir).sort().reverse();
        for (const ver of versions.slice(0, 3)) {
          candidates.push(path.join(nvmDir, ver, "bin"));
        }
      }
    } catch {
      // ignore
    }
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    unique.push(dir);
  }
  return unique.join(sep);
}

export function findBinaryInPaths(
  binName: string,
  searchDirs: string[],
  existsExecutable: (filePath: string) => boolean = defaultIsExecutable,
): string | null {
  // npm also drops an extensionless sh script and a .ps1 next to the .cmd shim; cmd.exe can run neither.
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of searchDirs) {
    for (const ext of exts) {
      const fullPath = path.join(dir, `${binName}${ext}`);
      if (existsExecutable(fullPath)) {
        return fullPath;
      }
    }
  }
  return null;
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultHttpProbe(url: string): Promise<HttpProbeResponse | null> {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, { timeout: 1500 }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, json: parsed });
        });
      });
      req.on("timeout", () => {
        req.destroy();
        resolve(null);
      });
      req.on("error", () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

export async function probeOllama(
  baseUrl = "http://127.0.0.1:11434",
  probeFn: HttpProbeFn = defaultHttpProbe,
): Promise<DetectedHttpService> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const res = await probeFn(`${cleanBase}/api/tags`);
  if (!res || res.status !== 200 || !res.json || typeof res.json !== "object") {
    return {
      id: "ollama",
      name: "Ollama",
      baseUrl: cleanBase,
      apiBaseUrl: `${cleanBase}/v1`,
      available: false,
      models: [],
    };
  }
  const rawModels = (res.json as { models?: Array<{ name?: string; model?: string }> }).models ?? [];
  const models = rawModels
    .map((m) => (m.name || m.model || "").trim())
    .filter(Boolean);
  return {
    id: "ollama",
    name: "Ollama",
    baseUrl: cleanBase,
    apiBaseUrl: `${cleanBase}/v1`,
    available: true,
    models,
  };
}

export async function probeLmStudio(
  baseUrl = "http://127.0.0.1:1234",
  probeFn: HttpProbeFn = defaultHttpProbe,
): Promise<DetectedHttpService> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const res = await probeFn(`${cleanBase}/v1/models`);
  if (!res || res.status !== 200 || !res.json || typeof res.json !== "object") {
    return {
      id: "lmstudio",
      name: "LM Studio",
      baseUrl: cleanBase,
      apiBaseUrl: `${cleanBase}/v1`,
      available: false,
      models: [],
    };
  }
  const rawModels = (res.json as { data?: Array<{ id?: string }> }).data ?? [];
  const models = rawModels.map((m) => (m.id || "").trim()).filter(Boolean);
  return {
    id: "lmstudio",
    name: "LM Studio",
    baseUrl: cleanBase,
    apiBaseUrl: `${cleanBase}/v1`,
    available: true,
    models,
  };
}

export function detectLocalCliAgents(
  searchDirs?: string[],
  existsExecutable: (filePath: string) => boolean = defaultIsExecutable,
): DetectedCliAgent[] {
  const sep = process.platform === "win32" ? ";" : ":";
  const dirs = searchDirs ?? buildEnrichedPath().split(sep).filter(Boolean);
  return CLI_DEFS.map((def) => {
    const found = findBinaryInPaths(def.bin, dirs, existsExecutable);
    return {
      id: def.id,
      name: def.name,
      bin: def.bin,
      path: found ?? "",
      installed: Boolean(found),
    };
  });
}

/**
 * Explicitly triggered scan for local HTTP LLM services and installed AI Agent CLIs.
 * Never called automatically on plugin load.
 */
export async function scanLocalAiEnvironment(options?: {
  ollamaBaseUrl?: string;
  lmStudioBaseUrl?: string;
  probeFn?: HttpProbeFn;
}): Promise<LocalScanResult> {
  const probeFn = options?.probeFn ?? defaultHttpProbe;
  const [ollama, lmstudio] = await Promise.all([
    probeOllama(options?.ollamaBaseUrl || "http://127.0.0.1:11434", probeFn),
    probeLmStudio(options?.lmStudioBaseUrl || "http://127.0.0.1:1234", probeFn),
  ]);
  const cliAgents = await Promise.all(
    detectLocalCliAgents().map(async (agent) => {
      if (!agent.installed) return agent;
      const res = await runExecFile(agent.path, ["--version"], 5000);
      const version = res.ok ? firstLine(res.stdout || res.stderr) : "";
      return version ? { ...agent, version } : agent;
    }),
  );
  return {
    scannedAt: Date.now(),
    httpServices: [ollama, lmstudio],
    cliAgents,
  };
}

/** Whether the template's executable is this CLI, by file name (so a `my-codex` wrapper is not codex). */
export function templateRunsCli(template: string, cli: DetectedCliAgent["id"]): boolean {
  const exe = template.trim().match(/^"([^"]+)"|^(\S+)/);
  const name = (exe?.[1] ?? exe?.[2] ?? "").split(/[\\/]/).pop() ?? "";
  return new RegExp(`^${cli}(\\.(exe|cmd|bat))?$`, "i").test(name);
}

/** The known agent CLI a template runs, by its executable's file name. */
export function cliAgentForTemplate(template: string): { id: DetectedCliAgent["id"]; name: string } | null {
  const def = CLI_DEFS.find((d) => templateRunsCli(template, d.id));
  return def ? { id: def.id, name: def.name } : null;
}

export function buildCliCommandTemplate(
  agentId: DetectedCliAgent["id"],
  binPath: string,
): string {
  const quotedBin = /[\s&()^%!,;=]/.test(binPath) ? `"${binPath}"` : binPath;
  switch (agentId) {
    case "agy":
      return `${quotedBin} -p "{{prompt}}" --dangerously-skip-permissions`;
    case "claude":
      // Pin the Verso MCP server per run (no reliance on `claude mcp add`), and run least-privilege:
      // without --tools/--permission-mode the child inherits the user's global mode (often
      // bypassPermissions) and could Bash/Edit the vault around revision locks and human review.
      // Read is deliberately NOT in --allowedTools: dontAsk already allows reads inside the cwd
      // (the vault), while a blanket "Read" approval would also allow reading any file on disk.
      // The prompt arrives on stdin: cmd.exe cannot carry it as an argument safely.
      // mcp__verso-cloud__* only matters when the opt-in Verso Cloud research server is in the config.
      return `${quotedBin} -p --mcp-config "{{mcpConfig}}" --strict-mcp-config --tools "Read,WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*,mcp__verso-cloud__*,WebFetch,WebSearch"`;
    case "codex":
      // Vaults are rarely Git repos; read-only overrides a user-wide full-access sandbox so edits go through
      // Verso review; the Verso server is injected per run (auth header from env only when a token is set)
      // and its tools pre-approved, since `exec` cannot answer approval prompts. `-` reads the prompt from stdin.
      return `${quotedBin} exec --skip-git-repo-check --ephemeral --sandbox read-only -c mcp_servers.obsidian-verso.url={{mcpUrl}} -c mcp_servers.obsidian-verso.env_http_headers.Authorization=VERSO_MCP_AUTHORIZATION -c mcp_servers.obsidian-verso.default_tools_approval_mode=approve -`;
    case "gemini":
      return `${quotedBin} -p "{{prompt}}"`;
    case "pi":
      return `${quotedBin} --print --session-id "verso-{{slug}}" "{{prompt}}"`;
  }
}

export function buildMcpRegistrationArgs(
  agentId: DetectedCliAgent["id"],
  mcpUrl: string,
  authToken?: string,
): string[] {
  const token = (authToken ?? "").trim();
  switch (agentId) {
    case "agy": {
      const args = ["mcp", "add", "--type", "http"];
      if (token) args.push("--header", `Authorization: Bearer ${token}`);
      args.push("obsidian-verso", mcpUrl);
      return args;
    }
    case "claude": {
      const args = ["mcp", "add", "--transport", "http", "--scope", "user", "obsidian-verso", mcpUrl];
      if (token) args.push("--header", `Authorization: Bearer ${token}`);
      return args;
    }
    case "codex":
      return ["mcp", "add", "obsidian-verso", "--url", mcpUrl];
    case "gemini": {
      const args = ["mcp", "add", "--scope", "user", "--transport", "http", "--trust", "obsidian-verso", mcpUrl];
      if (token) args.push("--header", `Authorization: Bearer ${token}`);
      return args;
    }
    case "pi":
      return [
        "mcp",
        "add",
        "obsidian-verso",
        "--url",
        mcpUrl,
        "--exposure",
        "direct",
        "--description",
        "Obsidian Verso live note and canvas collaboration tools",
      ];
  }
}

function runExecFile(
  binPath: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PATH: buildEnrichedPath(process.env.PATH),
    };
    // Node refuses to run .cmd/.bat shims (how npm installs CLIs on Windows) without a shell.
    const viaShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(binPath);
    const file = viaShell ? quoteForCmd(binPath) : binPath;
    const argv = viaShell ? args.map(quoteForCmd) : args;
    execFile(file, argv, { env, timeout: timeoutMs, shell: viaShell, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const errCode = typeof (err as { code?: unknown }).code === "number"
          ? ((err as { code: number }).code)
          : null;
        resolve({
          ok: false,
          stdout: (stdout ?? "").trim(),
          stderr: (stderr || err.message || "").trim(),
          code: errCode,
        });
        return;
      }
      resolve({
        ok: true,
        stdout: (stdout ?? "").trim(),
        stderr: (stderr ?? "").trim(),
        code: 0,
      });
    });
  });
}

/** Quotes a cmd.exe argument; only for our own values (paths, URLs, tokens), never free text. */
function quoteForCmd(arg: string): string {
  return /[\s&|<>^()]/.test(arg) ? `"${arg}"` : arg;
}

export async function registerLocalCliMcp(
  agent: DetectedCliAgent,
  mcpUrl: string,
  authToken?: string,
): Promise<CliRegistrationResult> {
  const commandTemplate = buildCliCommandTemplate(agent.id, agent.path || agent.bin);
  const binPath = agent.path || agent.bin;
  const args = buildMcpRegistrationArgs(agent.id, mcpUrl, authToken);

  // For claude / gemini, remove stale entry first if re-registering so add never errors on duplicate name
  if (agent.id === "claude" || agent.id === "gemini") {
    await runExecFile(binPath, ["mcp", "remove", "obsidian-verso"], 5000);
  }

  const res = await runExecFile(binPath, args, 10_000);
  if (res.ok) {
    return {
      ok: true,
      commandTemplate,
      detail: res.stdout || "Registered",
    };
  }
  return {
    ok: false,
    commandTemplate,
    detail: (res.stderr || res.stdout || "Registration exited non-zero").slice(0, 180),
  };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0].trim().slice(0, 40);
}

export async function testLocalLlmConnection(
  kind: "ollama" | "lmstudio",
  baseUrl: string,
  probeFn: HttpProbeFn = defaultHttpProbe,
): Promise<ConnectionTestResult> {
  const started = Date.now();
  const service =
    kind === "ollama"
      ? await probeOllama(baseUrl, probeFn)
      : await probeLmStudio(baseUrl, probeFn);
  const latencyMs = Math.max(1, Date.now() - started);
  if (!service.available) {
    return {
      ok: false,
      latencyMs,
      detail: `${service.name} (${service.baseUrl}) is unreachable`,
    };
  }
  return {
    ok: true,
    latencyMs,
    modelCount: service.models.length,
    detail: `${service.models.length} model(s)`,
  };
}

export async function testLocalCliConnection(
  agent: DetectedCliAgent,
  mcpHealthUrl: string,
  probeFn: HttpProbeFn = defaultHttpProbe,
): Promise<ConnectionTestResult> {
  const started = Date.now();
  const health = await probeFn(mcpHealthUrl);
  if (!health || health.status !== 200) {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - started),
      detail: `MCP server not reachable (${mcpHealthUrl})`,
    };
  }
  const binPath = agent.path || agent.bin;
  const ver = await runExecFile(binPath, ["--version"], 6000);
  const latencyMs = Math.max(1, Date.now() - started);
  if (!ver.ok) {
    return {
      ok: false,
      latencyMs,
      detail: ver.stderr || `${agent.bin} --version failed`,
    };
  }
  return {
    ok: true,
    latencyMs,
    detail: firstLine(ver.stdout || ver.stderr) || agent.bin,
  };
}

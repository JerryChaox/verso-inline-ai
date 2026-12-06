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
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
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
          let parsed: unknown = null;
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
  const cliAgents = detectLocalCliAgents();
  return {
    scannedAt: Date.now(),
    httpServices: [ollama, lmstudio],
    cliAgents,
  };
}

export function buildCliCommandTemplate(
  agentId: DetectedCliAgent["id"],
  binPath: string,
): string {
  const quotedBin = binPath.includes(" ") ? `"${binPath}"` : binPath;
  switch (agentId) {
    case "agy":
      return `${quotedBin} -p "{{prompt}}" --dangerously-skip-permissions`;
    case "claude":
      // Pin the Verso MCP server per run (no reliance on `claude mcp add`), and run least-privilege:
      // without --tools/--permission-mode the child inherits the user's global mode (often
      // bypassPermissions) and could Bash/Edit the vault around revision locks and human review.
      // Read is deliberately NOT in --allowedTools: dontAsk already allows reads inside the cwd
      // (the vault), while a blanket "Read" approval would also allow reading any file on disk.
      return `${quotedBin} -p "{{prompt}}" --mcp-config "{{mcpConfig}}" --strict-mcp-config --tools "Read,WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*,WebFetch,WebSearch"`;
    case "codex":
      return `${quotedBin} exec "{{prompt}}"`;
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
    execFile(binPath, args, { env, timeout: timeoutMs }, (err, stdout, stderr) => {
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
  const firstLine = (ver.stdout || ver.stderr || agent.bin).split(/\r?\n/)[0].trim().slice(0, 40);
  return {
    ok: true,
    latencyMs,
    detail: firstLine || agent.bin,
  };
}

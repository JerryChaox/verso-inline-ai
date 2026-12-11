import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}
import { VersoToolExecutor } from "../src/core/tools";
import type { VaultBridge } from "../src/core/vaultBridge";
import { selectThreadDecorations } from "../src/editor/inlineDetection";
import type { BuiltinAgentRunner } from "../src/engine/builtinRunner";
import { VersoTaskCoordinator } from "../src/engine/coordinator";
import { buildCliCommandTemplate, findBinaryInPaths, templateRunsCli } from "../src/engine/localDetector";
import {
  BoundedOutput,
  buildCliSpawnCommand,
  removeStaleMcpConfigs,
  summarizeCliOutput,
  cloudMcpMounts,
  cloudMcpUrl,
  VersoMcpServer,
  withClaudeCloudTools,
  withCodexCloudMcp,
} from "../src/engine/mcpServer";
import { describeExecutionRoute } from "../src/core/routingInfo";
import { setLocaleOverrideForTest } from "../src/i18n";
import { alignActiveCliWithTemplate, VersoStore } from "../src/state/store";
import type { CommentThread, VersoSettings } from "../src/types";

setLocaleOverrideForTest("en");

const NOTE = "Untitled.md";
const ANCHOR = "@https://arxiv.org/abs/2611.33102 我想知道这个论文的结构";

// Waits for stdin EOF, then fails the way `claude -p` does when logged out: message on stdout only.
// With stdin left open this would hang until the test times out.
const STDOUT_AUTH_FAILURE =
  `node -e 'process.stdin.on("data",()=>{}).on("end",()=>{console.log("Invalid API key · Please run /login");process.exit(1)})' "{{prompt}}"`;

function setup(settings: Partial<VersoSettings>, vaultPath?: string) {
  const files = new Map([[NOTE, `# Notes\n\n${ANCHOR}\n`]]);
  const vault = {
    readFile: async (p: string) => files.get(p) ?? null,
    writeFile: async (p: string, c: string) => void files.set(p, c),
  } as unknown as VaultBridge;
  const store = new VersoStore(
    { settings: { engineMode: "external_mcp", wakeupMode: "cli", ...settings } },
    async () => {},
  );
  const notices: string[] = [];
  const server = new VersoMcpServer(store, new VersoToolExecutor(store, vault), {
    vaultPath,
    onNotice: (m) => notices.push(m),
  });
  const coordinator = new VersoTaskCoordinator(store, {} as BuiltinAgentRunner, server);
  const submit = () =>
    coordinator.submitNewTask({ kind: "markdown", path: NOTE, anchorText: ANCHOR }, ANCHOR.slice(1));
  return { store, server, notices, submit };
}

async function waitUntilSettled(store: VersoStore, id: string, timeoutMs = 5000): Promise<number> {
  const started = Date.now();
  while (store.getThread(id)?.status === "working") {
    if (Date.now() - started > timeoutMs) throw new Error("thread still working");
    await new Promise((r) => setTimeout(r, 10));
  }
  return Date.now() - started;
}

describe("CLI wakeup via real /bin/sh", () => {
  it("closes stdin, surfaces a stdout-only failure in under 1s, and drops the queued task", async () => {
    const { store, notices, submit } = setup({ cliCommandTemplate: STDOUT_AUTH_FAILURE });

    const thread = await submit();
    const elapsed = await waitUntilSettled(store, thread.id);

    expect(elapsed).toBeLessThan(1000);
    const failed = store.getThread(thread.id)!;
    expect(failed.status).toBe("open");
    expect(failed.lastError).toContain("Invalid API key · Please run /login");
    expect(notices.join("\n")).toContain("Invalid API key");
    expect(store.activities.some((a) => a.status === "error" && a.summary.includes("Please run /login"))).toBe(true);
    expect(store.getExternalQueueSize()).toBe(0);
  });

  it("retrying the same line supersedes the failed thread and renders Working again", async () => {
    const { store, submit, server } = setup({ cliCommandTemplate: STDOUT_AUTH_FAILURE });
    const first = await submit();
    await waitUntilSettled(store, first.id);

    store.updateSettings({ cliCommandTemplate: `sleep 0.3; exit 1 # "{{prompt}}"` });
    const retry = await submit();

    expect(store.getThread(first.id)!.status).toBe("resolved");
    const visible = selectThreadDecorations(store.getThreadsForPath(NOTE), `# Notes\n\n${ANCHOR}\n`, []);
    expect(visible.map((v) => [v.thread.id, v.kind])).toEqual([[retry.id, "working"]]);

    await waitUntilSettled(store, retry.id);
    expect(server).toBeDefined();
  });

  it("treats a clean exit that never replied as a visible failure with the agent's output", async () => {
    const { store, submit } = setup({
      cliCommandTemplate: `echo "I don't have access to verso_read_note" # "{{prompt}}"`,
    });
    const thread = await submit();
    await waitUntilSettled(store, thread.id);

    expect(store.getThread(thread.id)!.status).toBe("open");
    expect(store.getThread(thread.id)!.lastError).toContain("I don't have access to verso_read_note");
  });
});

describe("CLI working directory", () => {
  it("runs the agent from the vault root and exposes it as VERSO_VAULT_PATH", async () => {
    const vaultPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verso-vault-")));
    const { store, submit } = setup(
      { cliCommandTemplate: `echo "cwd=$(pwd) env=$VERSO_VAULT_PATH"; exit 1 # "{{prompt}}"` },
      vaultPath,
    );
    const thread = await submit();
    await waitUntilSettled(store, thread.id);

    expect(store.getThread(thread.id)!.lastError).toBe(`cwd=${vaultPath} env=${vaultPath}`);
    fs.rmSync(vaultPath, { recursive: true });
  });
});

describe("Inline thread decorations", () => {
  const thread = (id: string, status: CommentThread["status"], createdAt: number, lastError?: string) =>
    ({
      id,
      status,
      lastError,
      createdAt,
      updatedAt: createdAt,
      target: { kind: "markdown", path: NOTE, anchorText: ANCHOR },
      messages: [],
    }) as CommentThread;
  const text = `${ANCHOR}\n`;

  it("never lets stale open threads claim the anchor ahead of a live run", () => {
    const picked = selectThreadDecorations(
      [thread("legacy", "open", 1), thread("failed", "open", 2, "boom"), thread("live", "working", 3)],
      text,
      [],
    );
    expect(picked.map((p) => p.thread.id)).toEqual(["live"]);
  });

  it("shows the newest failure when nothing is running", () => {
    const picked = selectThreadDecorations(
      [thread("old", "open", 1, "first"), thread("new", "open", 2, "second")],
      text,
      [],
    );
    expect(picked.map((p) => [p.thread.id, p.kind])).toEqual([["new", "error"]]);
  });
});

describe("wait_for_tasks wakeup", () => {
  it("labels the pill as waiting, hints when no client is connected, and closes the loop over MCP", async () => {
    const { store, server, notices, submit } = setup({ wakeupMode: "wait_for_tasks" });
    const thread = await submit();
    await new Promise((r) => setTimeout(r, 0));

    expect(store.getThread(thread.id)!.progressLabel).toBe("Waiting for MCP agent…");
    expect(notices.some((n) => n.includes("verso_wait_for_tasks"))).toBe(true);

    const call = (name: string, args: Record<string, unknown>) =>
      server.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

    const polled = await call("verso_wait_for_tasks", { timeoutSeconds: 1 });
    const tasks = JSON.parse((polled!.result as { content: Array<{ text: string }> }).content[0].text).data.tasks;
    expect(tasks.map((t: { commentId: string }) => t.commentId)).toContain(thread.id);
    expect(store.getThread(thread.id)!.progressLabel).toBe("MCP agent picked it up…");

    await call("verso_reply_comment", { commentId: thread.id, message: "Done", resolve: true });
    expect(store.getThread(thread.id)!.status).toBe("resolved");
    expect(store.getThread(thread.id)!.progressLabel).toBeUndefined();
  });
});

describe("External task queue", () => {
  it("drops a queued task as soon as its thread is resolved, even if the agent process lingers", () => {
    const store = new VersoStore(null, async () => {});
    const replied = store.createThread({ kind: "markdown", path: NOTE }, "a");
    const dismissed = store.createThread({ kind: "markdown", path: NOTE }, "b");
    store.enqueueExternalWakeup(NOTE, replied.id);
    store.enqueueExternalWakeup(NOTE, dismissed.id);

    store.appendAiReply(replied.id, "done", true);
    store.resolveThread(dismissed.id);
    expect(store.getExternalQueueSize()).toBe(0);
  });
});

describe("CLI output helpers and MCP config pinning", () => {
  it("bounds captured output and drops warning noise ahead of the real error", () => {
    const out = new BoundedOutput(20);
    out.append("0123456789");
    out.append("x".repeat(100));
    out.append("TAIL");
    expect(out.toString().startsWith("0123456789")).toBe(true);
    expect(out.toString().endsWith("TAIL")).toBe(true);
    expect(out.toString().length).toBeLessThan(30);

    expect(
      summarizeCliOutput({
        stdout: "Invalid API key · Please run /login\n",
        stderr: "Warning: no stdin data received in 3s, proceeding without it.\n",
      }).detail,
    ).toBe("Invalid API key · Please run /login");
  });

  it("pins the real failure line of each agent CLI and never leaks Codex's prompt echo", () => {
    const fixture = (name: string) => {
      const file = path.join(__dirname, "fixtures", "cli", name);
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    };
    const summarize = (cli: string, prompt?: string) =>
      summarizeCliOutput({ stdout: fixture(`${cli}.stdout.txt`), stderr: fixture(`${cli}.stderr.txt`), prompt });

    const codex = summarize("codex", '[verso review] New feedback on the Obsidian note "Private/Thesis.md"');
    expect(codex.detail).toMatch(
      /^ERROR: unexpected status 401 Unauthorized: Missing bearer .* · warning: Model metadata for `gpt-6\.2-sol` not found\./,
    );
    expect(codex.full).not.toMatch(/Thesis|workdir|OpenAI Codex v|Reconnecting|models cache/);

    expect(summarize("claude").detail).toBe(
      "There's an issue with the selected model (nonexistent-model-xyz). It may not exist or you may not have access to it. Run --model to pick a different model.",
    );
    const gemini = summarize("gemini");
    expect(gemini.detail).toMatch(/^Gemini CLI is not running in a trusted directory\. .* · Error authenticating: IneligibleTierError/);
    expect(gemini.full).not.toMatch(/\x1b|^at |reasonCode/m);
    expect(summarize("agy").detail).toBe(
      'error: invalid model selection (--model "nonexistent-model-xyz" --effort ""): model nonexistent-model-xyz is not recognized as a known model or custom model in settings',
    );
    expect(summarize("pi").detail).toBe('Error: Model "nonexistent-model-xyz" not found. Use --list-models to see available models.');
  });

  it("pins Verso MCP into Claude Code and Codex runs and upgrades their saved legacy defaults", () => {
    const claude = buildCliCommandTemplate("claude", "/opt/homebrew/bin/claude");
    expect(claude).not.toContain("{{prompt}}");
    expect(claude).toContain('--mcp-config "{{mcpConfig}}" --strict-mcp-config');
    expect(claude).toContain('--tools "Read,WebFetch,WebSearch" --permission-mode dontAsk');
    // A blanket "Read" approval would let the agent read any file on disk; cwd (the vault) scopes it.
    expect(claude).toContain('--allowedTools "mcp__obsidian-verso__*,mcp__verso-cloud__*,WebFetch,WebSearch"');
    expect(buildCliSpawnCommand(claude, { slug: "s", model: "m", prompt: "p", platform: "darwin" })).toContain(
      '--mcp-config "$VERSO_MCP_CONFIG"',
    );

    const codex = buildCliCommandTemplate("codex", "/opt/homebrew/bin/codex");
    expect(codex).not.toContain("{{prompt}}");
    expect(codex).toMatch(/ exec --skip-git-repo-check .*--sandbox read-only .* -$/);
    expect(
      buildCliSpawnCommand(codex, { slug: "s", model: "m", prompt: "p", mcpUrl: "http://127.0.0.1:27126/mcp" }),
    ).toContain("-c mcp_servers.obsidian-verso.url=http://127.0.0.1:27126/mcp ");

    const winCodex = String.raw`C:\Users\Li Lei\AppData\Roaming\npm\codex.cmd`;
    const shipped: Array<[string, string]> = [
      ['/opt/homebrew/bin/claude -p "{{prompt}}" --allowedTools "mcp__obsidian-verso__*"', claude], // 0.4.1
      ['/opt/homebrew/bin/claude -p "{{prompt}}" --mcp-config "{{mcpConfig}}" --strict-mcp-config --tools "WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*,WebFetch,WebSearch"', claude], // 0.4.2
      ['/opt/homebrew/bin/claude -p "{{prompt}}" --mcp-config "{{mcpConfig}}" --strict-mcp-config --tools "Read,WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*,WebFetch,WebSearch"', claude], // 0.4.3–0.4.5
      ['/opt/homebrew/bin/claude -p --mcp-config "{{mcpConfig}}" --strict-mcp-config --tools "Read,WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*,WebFetch,WebSearch"', claude], // 0.4.6–0.4.7
      ['/opt/homebrew/bin/codex exec "{{prompt}}"', codex],
      [`"${winCodex}" exec "{{prompt}}"`, buildCliCommandTemplate("codex", winCodex)],
    ];
    for (const [legacy, upgraded] of shipped) {
      expect(new VersoStore({ settings: { cliCommandTemplate: legacy } }, async () => {}).settings.cliCommandTemplate).toBe(upgraded);
    }

    for (const custom of [
      '/opt/homebrew/bin/claude -p "{{prompt}}" --model opus',
      '/opt/homebrew/bin/codex exec --model o3 "{{prompt}}"',
      '/usr/local/bin/my-codex-wrapper exec "{{prompt}}"',
      '/usr/local/bin/my-codex exec "{{prompt}}"',
    ]) {
      expect(new VersoStore({ settings: { cliCommandTemplate: custom } }, async () => {}).settings.cliCommandTemplate).toBe(custom);
    }
  });

  it("keeps Windows command lines inside cmd.exe quoting: config file path, flattened prompt, length cap", () => {
    const claude = buildCliCommandTemplate("claude", String.raw`C:\Program Files\nodejs\claude.cmd`);
    const configPath = String.raw`C:\Users\李雷\AppData\Local\Temp\verso-mcp-ab12cd34-x.json`;
    const cmd = buildCliSpawnCommand(claude, { slug: "s", model: "m", prompt: "p", mcpConfigPath: configPath, platform: "win32" });
    expect(cmd.startsWith(String.raw`"C:\Program Files\nodejs\claude.cmd" -p --mcp-config "`)).toBe(true);
    expect(cmd).toContain(`--mcp-config "${configPath}"`);
    expect(cmd).not.toContain("$VERSO");

    const prompt = 'Fix "A & B" | 100% done\n```verso-map\nC:\\notes\\';
    expect(buildCliSpawnCommand('gemini -p "{{prompt}}"', { slug: "s", model: "m", prompt, platform: "win32" })).toBe(
      'gemini -p "Fix \'A & B\' | 100％ done ```verso-map C:\\notes"',
    );
    expect(() =>
      buildCliSpawnCommand('gemini -p "{{prompt}}"', { slug: "s", model: "m", prompt: "x".repeat(9000), platform: "win32" }),
    ).toThrow(/stdin/);
  });

  it("prefers the .cmd shim npm installs on Windows over its extensionless sh script", () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const files = new Set(["npm/codex", "npm/codex.cmd", "npm/codex.ps1", "git-bash/claude"]);
      const exists = (p: string) => files.has(p.replace(/\\/g, "/"));
      expect(findBinaryInPaths("codex", ["npm"], exists)).toBe(path.join("npm", "codex.cmd"));
      expect(findBinaryInPaths("claude", ["git-bash"], exists)).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
    }
  });
});

describe("Codex failure summary", () => {
  it("shows the tail error, not the startup banner or the echoed prompt, in the pill", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verso-codex-"));
    const fakeCodex = path.join(dir, "codex.js");
    // Shape copied from a real codex 0.147 run: benign cache error, banner, prompt echo, then the cause.
    fs.writeFileSync(
      fakeCodex,
      `let p = "";
process.stdin.on("data", (d) => (p += d)).on("end", () => {
  const apiError = JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account." } });
  process.stderr.write([
    "2026-12-10T12:08:22.567848Z ERROR codex_models_manager::manager: failed to load models cache: missing field \`supports_parallel_tool_calls\` at line 140 column 5",
    "OpenAI Codex v0.147.0", "--------", "workdir: C:/Users/me/vault", "model: gpt-6.2-sol", "provider: openai",
    "approval: never", "sandbox: read-only", "reasoning effort: medium", "reasoning summaries: none",
    "session id: 01a26397-1c89-79d0-a409-1161951eaac6", "--------", "user", p,
    "warning: Model metadata for \`gpt-6.2-sol\` not found.", "hook: SessionStart", "hook: SessionStart Completed",
    "ERROR: " + apiError, "ERROR: " + apiError, "",
  ].join("\\n"));
  process.exit(1);
});`,
    );
    const { store, submit } = setup({ cliCommandTemplate: `node "${fakeCodex}" exec -` });
    const thread = await submit();
    await waitUntilSettled(store, thread.id);

    expect(store.getThread(thread.id)!.lastError).toBe(
      "ERROR: The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account. · warning: Model metadata for `gpt-6.2-sol` not found.",
    );
    fs.rmSync(dir, { recursive: true });
  });
});

describe("CLI environment and temp files", () => {
  const ENV_PROBE = `echo "cloud=$VERSO_CLOUD_TOKEN trust=$GEMINI_CLI_TRUST_WORKSPACE"; exit 1`;

  it("gives the Verso Cloud token and Gemini trust only to the CLIs that need them", async () => {
    const run = async (settings: Partial<VersoSettings>) => {
      const { store, submit } = setup({ cloudToken: "vs_test", cliCommandTemplate: ENV_PROBE, ...settings });
      const thread = await submit();
      await waitUntilSettled(store, thread.id);
      return store.getThread(thread.id)!.lastError;
    };
    expect(await run({ activeLocalAi: "claude" })).toBe("cloud= trust=");
    expect(await run({ activeLocalAi: "none", preferPiAgentOnCloud: true })).toBe("cloud=vs_test trust=");
    expect(await run({ activeLocalAi: "gemini" })).toBe("cloud= trust=true");

    // Hand-configured templates (activeLocalAi "none") are recognised by their executable.
    expect(templateRunsCli('/opt/homebrew/bin/pi --print "{{prompt}}"', "pi")).toBe(true);
    expect(templateRunsCli('"C:\\Users\\Li Lei\\AppData\\Roaming\\npm\\gemini.cmd" -p "{{prompt}}"', "gemini")).toBe(true);
    expect(templateRunsCli("/usr/local/bin/pipx run x", "pi")).toBe(false);
  });

  it("clears leftover --mcp-config files, which hold the MCP token, but not ones in use", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verso-tmp-"));
    const stale = path.join(dir, "verso-mcp-old.json");
    const fresh = path.join(dir, "verso-mcp-new.json");
    const other = path.join(dir, "other.json");
    for (const f of [stale, fresh, other]) fs.writeFileSync(f, "{}");
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(stale, hourAgo, hourAgo);
    fs.utimesSync(other, hourAgo, hourAgo);

    removeStaleMcpConfigs(dir);
    expect([stale, fresh, other].map((f) => fs.existsSync(f))).toEqual([false, true, true]);
    fs.rmSync(dir, { recursive: true });
  });
});

describe("CLI summary edge cases", () => {
  it("never lets an unclosed brace, a pasted banner or an 'at …' sentence hide the real error", () => {
    expect(
      summarizeCliOutput({ stdout: "", stderr: "Request failed with options {\nERROR: unexpected status 401 Unauthorized: final" })
        .detail,
    ).toBe("ERROR: unexpected status 401 Unauthorized: final");

    const prompt = "Notes from my Codex session:\nOpenAI Codex v0.175.0\nfunction f() {";
    const echoed = ["OpenAI Codex v0.175.0", "--------", "model: m", "--------", "user", ...prompt.split("\n")];
    expect(
      summarizeCliOutput({ stdout: "", stderr: [...echoed, "ERROR: quota exceeded"].join("\n"), prompt }).detail,
    ).toBe("ERROR: quota exceeded");

    expect(summarizeCliOutput({ stdout: "", stderr: "at least one model must be configured" }).detail).toBe(
      "at least one model must be configured",
    );
  });
});

describe("Verso Cloud research MCP for local CLIs (opt-in)", () => {
  const CLOUD = "https://cloud.verso.test";
  // A stand-in `codex` that prints the argv and env it was given, so the real /bin/sh spawn path is exercised.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "verso-fake-codex-"));
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(fakeCodex, `#!/bin/sh\necho "argv=$* auth=$VERSO_CLOUD_AUTHORIZATION config=$VERSO_MCP_CONFIG"\nexit 1\n`, { mode: 0o755 });
  const codexTemplate = buildCliCommandTemplate("codex", fakeCodex);
  const claudeProbe = `echo "config=$VERSO_MCP_CONFIG auth=$VERSO_CLOUD_AUTHORIZATION"; exit 1 # --mcp-config "{{mcpConfig}}"`;

  const run = async (settings: Partial<VersoSettings>) => {
    const { store, submit } = setup({ cloudWorkerUrl: CLOUD, cloudToken: "vs_live", ...settings });
    const thread = await submit();
    await waitUntilSettled(store, thread.id);
    // The activity log keeps the full output; the pill's lastError is truncated.
    const output = store.activities.find((a) => a.status === "error")?.summary ?? "";
    return { output, store };
  };

  it("is off by default: no verso-cloud server, no cloud credential in the Claude config or Codex run", async () => {
    const { server } = setup({ cloudWorkerUrl: CLOUD, cloudToken: "vs_live" });
    expect(Object.keys(JSON.parse(server.buildMcpConfigJson()).mcpServers)).toEqual(["obsidian-verso"]);

    const claude = await run({ activeLocalAi: "claude", cliCommandTemplate: claudeProbe });
    expect(claude.output).not.toMatch(/verso-cloud|vs_live/);
    const codex = await run({ activeLocalAi: "codex", cliCommandTemplate: codexTemplate });
    expect(codex.output).not.toMatch(/verso-cloud|vs_live|VERSO_CLOUD_AUTHORIZATION/);
  });

  it("never mounts a dead server when opted in without a Cloud token", async () => {
    const { server } = setup({ attachCloudResearchMcp: true, cloudToken: "  " });
    expect(JSON.parse(server.buildMcpConfigJson()).mcpServers["verso-cloud"]).toBeUndefined();

    const codex = await run({ attachCloudResearchMcp: true, cloudToken: "", activeLocalAi: "codex", cliCommandTemplate: codexTemplate });
    expect(codex.output).not.toMatch(/verso-cloud|VERSO_CLOUD_AUTHORIZATION|auth=Bearer/);
  });

  it("mounts verso-cloud next to obsidian-verso for Claude Code, with its tools pre-approved", async () => {
    const { server } = setup({ attachCloudResearchMcp: true, cloudWorkerUrl: `${CLOUD}/`, cloudToken: " vs_live " });
    expect(JSON.parse(server.buildMcpConfigJson()).mcpServers).toEqual({
      "obsidian-verso": { type: "http", url: "http://127.0.0.1:27124/mcp" },
      "verso-cloud": { type: "http", url: `${CLOUD}/mcp`, headers: { Authorization: "Bearer vs_live" } },
    });
    expect(buildCliCommandTemplate("claude", "claude")).toContain("mcp__verso-cloud__*");

    const claude = await run({
      attachCloudResearchMcp: true,
      activeLocalAi: "claude",
      activeLocalAiLabel: "Claude Code",
      cliCommandTemplate: claudeProbe,
    });
    expect(claude.output).toContain(`"verso-cloud":{"type":"http","url":"${CLOUD}/mcp","headers":{"Authorization":"Bearer vs_live"}}`);
    expect(claude.output).toMatch(/auth=$/);
    expect(claude.store.activities.some((a) => a.summary === "Spawning Claude Code + Verso Cloud research MCP…")).toBe(true);
  });

  it("adds verso-cloud to one Codex run via -c, with the bearer only in the child env", async () => {
    const codex = await run({ attachCloudResearchMcp: true, activeLocalAi: "codex", cliCommandTemplate: codexTemplate });
    expect(codex.output).toContain(
      `-c mcp_servers.verso-cloud.url=${CLOUD}/mcp -c mcp_servers.verso-cloud.env_http_headers.Authorization=VERSO_CLOUD_AUTHORIZATION -c mcp_servers.verso-cloud.default_tools_approval_mode=approve`,
    );
    expect(codex.output).toContain("-c mcp_servers.obsidian-verso.url=http://127.0.0.1:27124/mcp");
    expect(codex.output).toContain("auth=Bearer vs_live");
    expect(codex.output.slice(0, codex.output.indexOf(" auth="))).not.toContain("vs_live");
    // Codex never reads --mcp-config, so its env config stays local-only.
    expect(codex.output).not.toMatch(/config=.*verso-cloud/);

    // Gemini and other CLIs are not wired for it: no credential leaks into their env.
    const gemini = await run({ attachCloudResearchMcp: true, activeLocalAi: "gemini", cliCommandTemplate: `echo "auth=$VERSO_CLOUD_AUTHORIZATION cfg=$VERSO_MCP_CONFIG"; exit 1` });
    expect(gemini.output).not.toMatch(/vs_live|verso-cloud/);
  });

  it("refuses a Cloud URL that a shell would interpret instead of quoting it", () => {
    expect(withCodexCloudMcp('"C:\\npm\\codex.cmd" exec -', "https://x.dev/mcp")).toBe(
      '"C:\\npm\\codex.cmd" exec -c mcp_servers.verso-cloud.url=https://x.dev/mcp -c mcp_servers.verso-cloud.env_http_headers.Authorization=VERSO_CLOUD_AUTHORIZATION -c mcp_servers.verso-cloud.default_tools_approval_mode=approve -',
    );
    for (const bad of ["https://x.dev/mcp;rm -rf ~", "https://x.dev/$(id)/mcp", "https://x.dev/%PATH%/mcp", 'https://x.dev/"/mcp']) {
      expect(() => withCodexCloudMcp("codex exec -", bad)).toThrow(/plain http/);
    }
  });

  it("keeps the Cloud token out of Claude's argv: a 0600 config file, removed after the run", async () => {
    const fakeClaude = path.join(binDir, "claude");
    fs.writeFileSync(
      fakeClaude,
      `#!/bin/sh\necho "argv=$*"\nwhile [ $# -gt 0 ]; do if [ "$1" = --mcp-config ]; then echo "perm=$(ls -l "$2" | cut -c1-10) file=$(cat "$2")"; fi; shift; done\nexit 1\n`,
      { mode: 0o755 },
    );
    // A customized template (extra --model) never got the upgraded --allowedTools.
    const custom = `${fakeClaude} -p --mcp-config "{{mcpConfig}}" --model sonnet --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*"`;
    const { output } = await run({ attachCloudResearchMcp: true, activeLocalAi: "claude", cliCommandTemplate: custom });

    const argv = output.slice(output.indexOf("argv="), output.indexOf("perm="));
    expect(argv).not.toContain("vs_live");
    expect(argv).toContain('--allowedTools mcp__obsidian-verso__*,mcp__verso-cloud__*');
    expect(output).toContain("perm=-rw-------");
    expect(output).toContain('"Authorization":"Bearer vs_live"');
    const configPath = argv.match(/--mcp-config (\S+)/)![1];
    expect(fs.existsSync(configPath)).toBe(false);

    // Without the Cloud server the config holds only the loopback MCP and stays an env expansion.
    const off = await run({ activeLocalAi: "claude", cliCommandTemplate: custom });
    expect(off.output).toContain('--mcp-config {"mcpServers":{"obsidian-verso"');
    expect(off.output).not.toContain("mcp__verso-cloud__");
  });

  it.each([
    ["unquoted", "claude -p --allowedTools mcp__obsidian-verso__* x", 'claude -p --allowedTools "mcp__obsidian-verso__*,mcp__verso-cloud__*" x'],
    ["--allowed-tools alias", `claude --allowed-tools "Read,Edit" -p`, `claude --allowed-tools "Read,Edit,mcp__verso-cloud__*" -p`],
    ["= form", "claude --allowedTools=mcp__obsidian-verso__* -p", 'claude --allowedTools="mcp__obsidian-verso__*,mcp__verso-cloud__*" -p'],
    ["single-quoted", "claude --allowedTools 'Read' -p", "claude --allowedTools 'Read,mcp__verso-cloud__*' -p"],
    ["already present", `claude --allowedTools "mcp__verso-cloud__*" -p`, `claude --allowedTools "mcp__verso-cloud__*" -p`],
    ["none present", "claude -p --model sonnet", "claude -p --model sonnet"],
  ])("pre-approves Verso Cloud tools in a %s --allowedTools list", (_case, template, expected) => {
    expect(withClaudeCloudTools(template)).toBe(expected);
  });

  it("only mounts where the run can use it, and builds the URL with the URL parser", () => {
    const base = { attachCloudResearchMcp: true, cloudToken: "vs_live", wakeupMode: "cli" as const };
    const settings = (over: Partial<VersoSettings>) =>
      new VersoStore({ settings: { ...base, ...over } }, async () => {}).settings;

    const gemini = cloudMcpMounts(settings({ activeLocalAi: "gemini", cliCommandTemplate: 'gemini -p "{{prompt}}"' }));
    expect(gemini).toEqual({ claude: null, codex: null, codexUrlRejected: false });
    const claudeWait = cloudMcpMounts(settings({ wakeupMode: "wait_for_tasks", cliCommandTemplate: buildCliCommandTemplate("claude", "claude") }));
    expect(claudeWait.claude).toBeNull();

    expect(cloudMcpUrl(settings({ cloudWorkerUrl: "https://x.dev/base/?a=1#frag" }))).toBe("https://x.dev/base/mcp");
    expect(cloudMcpUrl(settings({ cloudWorkerUrl: "not a url" }))).toBeNull();
    const underscoreHost = settings({ cloudWorkerUrl: "https://my_worker.dev", cliCommandTemplate: codexTemplate });
    expect(cloudMcpMounts(underscoreHost).codex?.url).toBe("https://my_worker.dev/mcp");
    const unsafe = cloudMcpMounts(settings({ cloudWorkerUrl: "https://x.dev/a%20b", cliCommandTemplate: codexTemplate }));
    expect(unsafe).toMatchObject({ codex: null, codexUrlRejected: true });

    // `exec` is matched after the executable, never inside a quoted path.
    expect(withCodexCloudMcp('"C:\\tools exec bin\\codex.exe" exec -', "https://x.dev/mcp")).toMatch(
      /^"C:\\tools exec bin\\codex\.exe" exec -c mcp_servers\.verso-cloud\.url=https:\/\/x\.dev\/mcp /,
    );
    expect(withClaudeCloudTools(buildCliCommandTemplate("claude", "claude"))).toBe(buildCliCommandTemplate("claude", "claude"));
  });

  it("names the CLI the template really runs in the status, route and activity log", async () => {
    const stale = { activeLocalAi: "claude", activeLocalAiLabel: "Claude Code", cliCommandTemplate: codexTemplate } as const;
    const store = new VersoStore({ settings: { engineMode: "external_mcp", wakeupMode: "cli", ...stale } }, async () => {});
    expect([store.settings.activeLocalAi, store.settings.activeLocalAiLabel]).toEqual(["codex", "Codex CLI"]);
    expect(describeExecutionRoute(store.settings).modelLabel).toBe("Codex CLI (hosted by OpenAI)");

    store.updateSettings({ cliCommandTemplate: buildCliCommandTemplate("claude", "/opt/homebrew/bin/claude") });
    expect(alignActiveCliWithTemplate(store.settings)).toEqual({ activeLocalAi: "claude", activeLocalAiLabel: "Claude Code" });
    // Hand-configured templates and local HTTP models keep their identity.
    expect(alignActiveCliWithTemplate({ ...store.settings, cliCommandTemplate: "my-agent run" })).toEqual({});
    expect(alignActiveCliWithTemplate({ ...store.settings, activeLocalAi: "ollama" })).toEqual({});

    const unnamed = await run({ activeLocalAi: "none", activeLocalAiLabel: "", cliCommandTemplate: codexTemplate });
    expect(unnamed.store.activities.some((a) => a.summary === "Spawning Codex CLI…")).toBe(true);
  });
});

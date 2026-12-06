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
import { buildCliCommandTemplate } from "../src/engine/localDetector";
import {
  BoundedOutput,
  buildCliSpawnCommand,
  summarizeCliOutput,
  VersoMcpServer,
} from "../src/engine/mcpServer";
import { setLocaleOverrideForTest } from "../src/i18n";
import { VersoStore } from "../src/state/store";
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
      }),
    ).toBe("Invalid API key · Please run /login");
  });

  it("pins the Verso MCP server into Claude Code runs and upgrades saved legacy templates", () => {
    const template = buildCliCommandTemplate("claude", "/opt/homebrew/bin/claude");
    expect(template).toContain('--mcp-config "{{mcpConfig}}" --strict-mcp-config');
    expect(template).toContain('--tools "Read,WebFetch,WebSearch" --permission-mode dontAsk');
    // A blanket "Read" approval would let the agent read any file on disk; cwd (the vault) scopes it.
    expect(template).toContain('--allowedTools "mcp__obsidian-verso__*,WebFetch,WebSearch"');
    expect(buildCliSpawnCommand(template, { slug: "s", model: "m", prompt: "p", platform: "darwin" })).toContain(
      '--mcp-config "$VERSO_MCP_CONFIG"',
    );

    const shipped = [
      '/opt/homebrew/bin/claude -p "{{prompt}}" --allowedTools "mcp__obsidian-verso__*"', // 0.4.1
      '/opt/homebrew/bin/claude -p "{{prompt}}" --mcp-config "{{mcpConfig}}" --strict-mcp-config --tools "WebFetch,WebSearch" --permission-mode dontAsk --allowedTools "mcp__obsidian-verso__*,WebFetch,WebSearch"', // 0.4.2
    ];
    for (const legacy of shipped) {
      expect(new VersoStore({ settings: { cliCommandTemplate: legacy } }, async () => {}).settings.cliCommandTemplate).toBe(template);
    }

    const custom = '/opt/homebrew/bin/claude -p "{{prompt}}" --model opus';
    expect(new VersoStore({ settings: { cliCommandTemplate: custom } }, async () => {}).settings.cliCommandTemplate).toBe(custom);
  });
});

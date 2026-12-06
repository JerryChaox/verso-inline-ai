import { describe, expect, it } from "vitest";

// Provide window timer shim for Vitest Node environment (Obsidian plugin uses window.setTimeout)
if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = globalThis;
}
import {
  domBoxToPdfRect,
  formatPdfFigureClip,
  formatPdfQuoteClip,
  formatPdfSubpathLink,
  parsePdfBacklinksFromMarkdown,
  parsePdfRect,
  pdfRectToPercentBox,
} from "../src/core/pdfSubpath";
import { computeRevision, computeTextEdits } from "../src/core/revision";
import { describeExecutionRoute, formatBackendRequestError } from "../src/core/routingInfo";
import { VersoToolExecutor } from "../src/core/tools";
import type { FileContextInfo, VaultBridge, VaultSearchHit } from "../src/core/vaultBridge";
import { scoreVaultPathAndMetadata, tokenizeVaultQuery } from "../src/core/vaultSearch";
import {
  findInlineDirectiveInLine,
  isExcludedSyntaxNodeName,
} from "../src/editor/inlineDetection";
import {
  buildCliCommandTemplate,
  buildMcpRegistrationArgs,
  detectLocalCliAgents,
  isLocalHttpUrl,
  probeLmStudio,
  probeOllama,
} from "../src/engine/localDetector";
import { execSync } from "child_process";
import { buildReviewPrompt } from "../src/core/prompt";
import { buildCliSpawnCommand, VersoMcpServer } from "../src/engine/mcpServer";
import { setLocaleOverrideForTest, t } from "../src/i18n";
import { VersoStore } from "../src/state/store";
import { DEFAULT_SETTINGS } from "../src/types";

class MemoryVaultBridge implements VaultBridge {
  files = new Map<string, string>();
  refreshedCanvases: string[] = [];

  async readFile(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  async applyNoteRangeEdits(
    path: string,
    _ranges: Array<{ fromOffset: number; toOffset: number; insertText: string }>,
    fallbackContent: string,
  ): Promise<void> {
    this.files.set(path, fallbackContent);
  }

  async searchVault(query: string, limit: number): Promise<VaultSearchHit[]> {
    const q = query.toLowerCase();
    const hits: VaultSearchHit[] = [];
    for (const [path, content] of this.files.entries()) {
      if (!path.endsWith(".md")) continue;
      if (path.toLowerCase().includes(q) || content.toLowerCase().includes(q)) {
        hits.push({
          path,
          basename: path.split("/").pop()?.replace(/\.md$/, "") ?? path,
          headings: [],
          tags: [],
          snippet: content.slice(0, 140),
        });
      }
    }
    return hits.slice(0, limit);
  }

  async getFileContext(path: string): Promise<FileContextInfo | null> {
    const content = this.files.get(path);
    if (content === undefined) return null;
    const ext = path.split(".").pop() ?? "";
    return { path, extension: ext, size: content.length, isText: true, content };
  }

  async refreshCanvasIfOpen(path: string): Promise<void> {
    this.refreshedCanvases.push(path);
  }
}

describe("Inline @ detection & anti-misfire", () => {
  it("detects @ directive at line start or after whitespace, with or without trailing space", () => {
    const m1 = findInlineDirectiveInLine("@ add references here", 10, 31, "@");
    expect(m1).toEqual({
      from: 10,
      to: 31,
      rawText: "@ add references here",
      instruction: "add references here",
    });

    const m2 = findInlineDirectiveInLine("Some prose. @ summarize this", 0, 28, "@");
    expect(m2?.from).toBe(12);
    expect(m2?.instruction).toBe("summarize this");

    const m3 = findInlineDirectiveInLine("@帮我查两篇论文", 0, 8, "@");
    expect(m3?.from).toBe(0);
    expect(m3?.instruction).toBe("帮我查两篇论文");

    const m4 = findInlineDirectiveInLine("@", 0, 1, "@");
    expect(m4?.from).toBe(0);
    expect(m4?.instruction).toBe("");
  });

  it("ignores email addresses and non-whitespace-preceded @", () => {
    expect(findInlineDirectiveInLine("contact user@example.com now", 0, 20, "@")).toBeNull();
    expect(findInlineDirectiveInLine("foo@ bar", 0, 8, "@")).toBeNull();
  });

  it("identifies excluded syntax tree node names", () => {
    expect(isExcludedSyntaxNodeName("hmd-codeblock")).toBe(true);
    expect(isExcludedSyntaxNodeName("inline-code")).toBe(true);
    expect(isExcludedSyntaxNodeName("frontmatter")).toBe(true);
    expect(isExcludedSyntaxNodeName("math")).toBe(true);
    expect(isExcludedSyntaxNodeName("paragraph")).toBe(false);
  });
});

describe("Revision lock, suggestions, artifacts, anti-loop, and canvas tools", () => {
  it("enforces optimistic revision locking and applies surgical edits", async () => {
    const vault = new MemoryVaultBridge();
    vault.files.set("notes/rsi.md", "# RSI\n\n@ add references here\n");
    const store = new VersoStore(null, async () => {});
    const executor = new VersoToolExecutor(store, vault);

    const readRes = await executor.execute("verso_read_note", { path: "notes/rsi.md" });
    expect(readRes.ok).toBe(true);
    const rev = (readRes.data as { revision: string }).revision;

    // Stale revision must fail
    const badEdit = await executor.execute("verso_edit_note", {
      path: "notes/rsi.md",
      expectedRevision: "stale_rev_00",
      edits: [{ mode: "replace", targetText: "@ add references here", replacementText: "Done" }],
    });
    expect(badEdit.ok).toBe(false);
    expect(badEdit.error).toContain("Revision mismatch");

    // Matching revision succeeds
    const goodEdit = await executor.execute("verso_edit_note", {
      path: "notes/rsi.md",
      expectedRevision: rev,
      edits: [
        {
          mode: "replace",
          targetText: "@ add references here",
          replacementText: "## References\n- Paper A",
        },
      ],
    });
    expect(goodEdit.ok).toBe(true);
    expect(vault.files.get("notes/rsi.md")).toContain("## References\n- Paper A");
  });

  it("supports Suggestion Diff accept/reject and anti-loop comment state machine", async () => {
    const vault = new MemoryVaultBridge();
    vault.files.set("draft.md", "Intro paragraph.\n\n@ make a table\n");
    const store = new VersoStore(null, async () => {});
    const executor = new VersoToolExecutor(store, vault);

    const thread = store.createThread(
      { kind: "markdown", path: "draft.md", anchorText: "@ make a table" },
      "make a table",
    );
    expect(store.getActionableHumanThreads("draft.md")).toHaveLength(1);

    // AI asks a clarifying question (resolve=false) -> must NOT be actionable until human replies
    const askRes = await executor.execute("verso_reply_comment", {
      commentId: thread.id,
      message: "Should the table include latency and cost columns?",
      resolve: false,
    });
    expect(askRes.ok).toBe(true);
    expect(store.getActionableHumanThreads("draft.md")).toHaveLength(0);

    // Human replies -> thread becomes actionable again
    store.appendHumanReply(thread.id, "Yes, include both.");
    expect(store.getActionableHumanThreads("draft.md")).toHaveLength(1);

    // Propose suggestion & accept
    const rev = computeRevision(vault.files.get("draft.md")!);
    const sugRes = await executor.execute("verso_propose_suggestion", {
      path: "draft.md",
      expectedRevision: rev,
      targetText: "@ make a table",
      replacementText: "| Metric | Value |\n| --- | --- |\n| Latency | Low |",
      commentId: thread.id,
      rationale: "Added requested table",
    });
    expect(sugRes.ok).toBe(true);
    const sugId = (sugRes.data as { suggestion: { id: string } }).suggestion.id;

    // File untouched until accepted
    expect(vault.files.get("draft.md")).toContain("@ make a table");

    const accRes = await executor.reviewSuggestion(sugId, "accept");
    expect(accRes.ok).toBe(true);
    expect(vault.files.get("draft.md")).toContain("| Latency | Low |");
    expect(store.getThread(thread.id)?.status).toBe("resolved");
  });

  it("creates Verso Artifacts and embeds verso-artifact block", async () => {
    const vault = new MemoryVaultBridge();
    vault.files.set("paper.md", "Text\n\n@ visualize loop\n");
    const store = new VersoStore(null, async () => {});
    const executor = new VersoToolExecutor(store, vault);
    const rev = computeRevision(vault.files.get("paper.md")!);

    const res = await executor.execute("verso_create_artifact", {
      title: "Outer Loop",
      html: "<svg><rect width='100' height='40'/></svg>",
      notePath: "paper.md",
      expectedRevision: rev,
      replaceTargetText: "@ visualize loop",
      embedDirectly: true,
    });
    expect(res.ok).toBe(true);
    const artifactPath = (res.data as { artifactPath: string }).artifactPath;
    expect(vault.files.get(artifactPath)).toContain("<svg>");
    expect(vault.files.get("paper.md")).toContain("```verso-artifact");
    expect(vault.files.get("paper.md")).toContain(`src: ${artifactPath}`);
  });

  it("reads and mutates Obsidian Canvas with non-overlapping layout and edges", async () => {
    const vault = new MemoryVaultBridge();
    vault.files.set("notes/idea-a.md", "# Idea A\nModels improve harnesses.");
    vault.files.set(
      "board.canvas",
      JSON.stringify({
        nodes: [
          { id: "n1", type: "text", text: "Claim 1", x: 0, y: 0, width: 300, height: 180 },
          { id: "n2", type: "file", file: "notes/idea-a.md", x: 0, y: 240, width: 300, height: 180 },
        ],
        edges: [],
      }),
    );

    const store = new VersoStore(null, async () => {});
    const executor = new VersoToolExecutor(store, vault);

    const read = await executor.execute("verso_canvas_read", {
      path: "board.canvas",
      selectedNodeIds: ["n1", "n2"],
    });
    expect(read.ok).toBe(true);
    const data = read.data as {
      revision: string;
      nodes: Array<{ id: string; selected: boolean; filePreview?: string }>;
    };
    expect(data.nodes.find((n) => n.id === "n2")?.filePreview).toContain("Models improve harnesses");
    expect(data.nodes.filter((n) => n.selected)).toHaveLength(2);

    const mut = await executor.execute("verso_canvas_mutate", {
      path: "board.canvas",
      expectedRevision: data.revision,
      anchorNodeIds: ["n1"],
      ops: [
        { op: "add_text_node", id: "synth1", text: "## Synthesis\nCombined view." },
        { op: "add_edge", fromNode: "n1", toNode: "synth1", label: "supports" },
        { op: "add_edge", fromNode: "n2", toNode: "synth1", label: "evidence" },
      ],
    });
    expect(mut.ok).toBe(true);
    expect(vault.refreshedCanvases).toContain("board.canvas");

    const updated = JSON.parse(vault.files.get("board.canvas")!);
    expect(updated.nodes).toHaveLength(3);
    expect(updated.edges).toHaveLength(2);
    const newNode = updated.nodes.find((n: { id: string }) => n.id === "synth1");
    expect(newNode.x).toBeGreaterThanOrEqual(380);
  });

  it("handles text edits cleanly via computeTextEdits", () => {
    const res = computeTextEdits("A\nB\nC", [
      { mode: "insert_after", targetText: "B", replacementText: "B2" },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.newContent).toBe("A\nB\n\nB2\nC");
    }
  });
});

describe("Local MCP Server JSON-RPC + wait_for_tasks wakeup", () => {
  it("serves initialize, tools/list, tools/call, and instant wait_for_tasks wakeup", async () => {
    const vault = new MemoryVaultBridge();
    vault.files.set("lab.md", "# Lab\n\n@ check claims\n");
    const store = new VersoStore(
      { settings: { mcpPort: 28931, mcpHost: "127.0.0.1", mcpEnabled: true } },
      async () => {},
    );
    const executor = new VersoToolExecutor(store, vault);
    const server = new VersoMcpServer(store, executor);

    await server.start();
    try {
      const health = await fetch("http://127.0.0.1:28931/health").then((r) => r.json());
      expect(health.ok).toBe(true);

      const initResp = await fetch("http://127.0.0.1:28931/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }).then((r) => r.json());
      expect(initResp.result.serverInfo.name).toBe("obsidian-verso");

      const listResp = await fetch("http://127.0.0.1:28931/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }).then((r) => r.json());
      expect(listResp.result.tools.length).toBeGreaterThanOrEqual(12);

      // Start long-poll wait_for_tasks, then push a human trigger 40ms later
      const waitPromise = fetch("http://127.0.0.1:28931/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "verso_wait_for_tasks", arguments: { timeoutSeconds: 5 } },
        }),
      }).then((r) => r.json());

      setTimeout(() => {
        const th = store.createThread(
          { kind: "markdown", path: "lab.md", anchorText: "@ check claims" },
          "check claims",
        );
        store.enqueueExternalWakeup("lab.md", th.id);
      }, 40);

      const waitResp = await waitPromise;
      const payload = JSON.parse(waitResp.result.content[0].text);
      expect(payload.ok).toBe(true);
      expect(payload.data.tasks).toHaveLength(1);
      expect(payload.data.tasks[0].prompt).toContain("[verso review]");
      expect(payload.data.tasks[0].prompt).toContain("verso_read_note");
    } finally {
      await server.stop();
    }
  });

  it("hands off directly to an active wait_for_tasks waiter without spawning duplicate CLI", async () => {
    const vault = new MemoryVaultBridge();
    vault.files.set("hot.md", "# Hot\n\n@ refine\n");
    const store = new VersoStore(
      {
        settings: {
          engineMode: "external_mcp",
          wakeupMode: "cli",
          // Deliberately invalid binary so spawning would trigger an error if deduplication failed
          cliCommandTemplate: "/nonexistent-binary-should-not-spawn",
        },
      },
      async () => {},
    );
    const executor = new VersoToolExecutor(store, vault);
    let noticeCalled = false;
    const server = new VersoMcpServer(store, executor, {
      onNotice: () => {
        noticeCalled = true;
      },
    });

    const waitPromise = store.waitForExternalTasks(3000);
    expect(store.hasActiveExternalWaiter()).toBe(true);

    const thread = store.createThread(
      { kind: "markdown", path: "hot.md", anchorText: "@ refine" },
      "refine",
    );
    await server.dispatchExternalWakeup("hot.md", thread);

    const events = await waitPromise;
    expect(events).toHaveLength(1);
    expect(events[0].targetPath).toBe("hot.md");
    expect(noticeCalled).toBe(false);
  });
});

describe("Bilingual i18n & Local AI Detector", () => {
  it("switches cleanly between English and Chinese UI copy without mixing", () => {
    try {
      setLocaleOverrideForTest("en");
      expect(t("btnDetectLocal")).toBe("Detect local AI");
      expect(t("diffAccept")).toBe("✓ Accept");
      expect(t("scanSummary", { http: 1, cli: 3 })).toContain("1 local model server(s)");

      setLocaleOverrideForTest("zh");
      expect(t("btnDetectLocal")).toBe("检测本机 AI");
      expect(t("diffAccept")).toBe("✓ 接受");
      expect(t("scanSummary", { http: 1, cli: 3 })).toContain("1 个本地模型服务");
    } finally {
      setLocaleOverrideForTest(null);
    }
  });

  it("detects local loopback URLs, probes Ollama/LM Studio, and builds CLI MCP registration args", async () => {
    expect(isLocalHttpUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLocalHttpUrl("http://localhost:1234/v1")).toBe(true);
    expect(isLocalHttpUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLocalHttpUrl("")).toBe(false);

    const ollama = await probeOllama("http://127.0.0.1:11434", async (url) => {
      if (url.endsWith("/api/tags")) {
        return {
          status: 200,
          json: { models: [{ name: "qwen2.5:14b" }, { name: "deepseek-r1:14b" }] },
        };
      }
      return null;
    });
    expect(ollama.available).toBe(true);
    expect(ollama.apiBaseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(ollama.models).toEqual(["qwen2.5:14b", "deepseek-r1:14b"]);

    const lm = await probeLmStudio("http://127.0.0.1:1234", async () => null);
    expect(lm.available).toBe(false);
    expect(lm.models).toEqual([]);

    const clis = detectLocalCliAgents(["/mock/bin"], (p) =>
      p === "/mock/bin/claude" || p === "/mock/bin/codex",
    );
    expect(clis.find((c) => c.id === "claude")?.installed).toBe(true);
    expect(clis.find((c) => c.id === "codex")?.installed).toBe(true);
    expect(clis.find((c) => c.id === "gemini")?.installed).toBe(false);
    expect(clis.find((c) => c.id === "pi")?.installed).toBe(false);

    expect(buildMcpRegistrationArgs("agy", "http://127.0.0.1:27124/mcp")).toEqual([
      "mcp",
      "add",
      "--type",
      "http",
      "obsidian-verso",
      "http://127.0.0.1:27124/mcp",
    ]);
    expect(buildCliCommandTemplate("agy", "/Users/me/.local/bin/agy")).toContain(
      "--dangerously-skip-permissions",
    );
    expect(buildMcpRegistrationArgs("claude", "http://127.0.0.1:27124/mcp")).toContain("--scope");
    expect(buildMcpRegistrationArgs("gemini", "http://127.0.0.1:27124/mcp")).toContain("--trust");
    expect(buildMcpRegistrationArgs("codex", "http://127.0.0.1:27124/mcp")).toContain("--url");
    expect(buildCliCommandTemplate("claude", "/opt/homebrew/bin/claude")).toContain(
      "mcp__obsidian-verso__*",
    );
  });
});

describe("PDF Split-Screen Subpaths, Coords & Backlink Parsing", () => {
  it("converts DOM box to PDF++ bottom-left user-space rect and round-trips to percentage box", () => {
    // 612x792 page rendered at 612x792px
    const rect = domBoxToPdfRect(
      { left: 61.2, top: 79.2, width: 306, height: 158.4 },
      612,
      792,
    );
    expect(rect).toEqual({ x1: 61, y1: 554, x2: 367, y2: 713 });

    const pct = pdfRectToPercentBox(rect, 612, 792);
    expect(Math.round(pct.leftPct)).toBe(10);
    expect(Math.round(pct.topPct)).toBe(10);
    expect(Math.round(pct.widthPct)).toBe(50);
    expect(Math.round(pct.heightPct)).toBe(20);
  });

  it("formats PDF++-compatible quote & figure clips and parses backlinks from Markdown", () => {
    const rect = parsePdfRect("72,380,540,620")!;
    expect(rect).toEqual({ x1: 72, y1: 380, x2: 540, y2: 620 });

    const link = formatPdfSubpathLink("Papers/Scaling.pdf", 2, rect);
    expect(link).toBe("[[Papers/Scaling.pdf#page=2&rect=72,380,540,620|Scaling.pdf, p.2]]");

    const quote = formatPdfQuoteClip("Universal scaling collapses compute.", "Papers/Scaling.pdf", 2, rect);
    expect(quote).toContain("> Universal scaling collapses compute.");
    expect(quote).toContain("#page=2&rect=72,380,540,620");

    const fig = formatPdfFigureClip(
      "attachments/verso-clips/scaling-p2-abc.png",
      "Papers/Scaling.pdf",
      2,
      rect,
    );
    expect(fig).toContain("![[attachments/verso-clips/scaling-p2-abc.png]]");
    expect(fig).toContain("[[Papers/Scaling.pdf#page=2&rect=72,380,540,620|Scaling.pdf, p.2]]");

    const md = `# Study Notes\n\n${quote}\n\n${fig}\n`;
    const hits = parsePdfBacklinksFromMarkdown(md, "Notes/Study.md", "Papers/Scaling.pdf");
    expect(hits).toHaveLength(2);
    expect(hits[0].page).toBe(2);
    expect(hits[0].rect).toEqual(rect);
    expect(hits[0].noteBasename).toBe("Study");
    expect(hits[1].lineNumber).toBeGreaterThan(hits[0].lineNumber);
  });
});

describe("Dynamic Remote MCP Cloud Tool Discovery & Dispatch", () => {
  it("discovers new cloud tools via POST /mcp tools/list and dispatches tools/call without client updates", async () => {
    const store = new VersoStore(
      {
        settings: {
          ...DEFAULT_SETTINGS,
          engineMode: "verso_cloud",
          cloudWorkerUrl: "https://verso.test",
          cloudToken: "vs_test_token",
        },
      },
      async () => {},
    );
    const vault = new MemoryVaultBridge();
    const seenMethods: string[] = [];

    const executor = new VersoToolExecutor(store, vault, async (url, _token, body) => {
      expect(url).toBe("https://verso.test/mcp");
      const rpc = JSON.parse(body) as {
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      seenMethods.push(rpc.method);
      if (rpc.method === "tools/list") {
        return {
          ok: true,
          status: 200,
          json: {
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [
                {
                  name: "custom_zotero_lookup",
                  description: "Future cloud tool not hardcoded in plugin",
                  statusLabel: { en: "Checking Zotero…", zh: "正在查询 Zotero…" },
                  inputSchema: {
                    type: "object",
                    properties: { query: { type: "string" } },
                    required: ["query"],
                  },
                },
              ],
            },
          },
        };
      }
      if (rpc.method === "tools/call") {
        expect(rpc.params?.name).toBe("custom_zotero_lookup");
        return {
          ok: true,
          status: 200,
          json: {
            jsonrpc: "2.0",
            id: 2,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ ok: true, data: { hits: 3, q: rpc.params?.arguments?.query } }),
                },
              ],
              isError: false,
            },
          },
        };
      }
      return { ok: false, status: 400, json: {} };
    });

    const defs = await executor.getDefinitionsAsync(false, true);
    expect(defs.some((d) => d.name === "custom_zotero_lookup")).toBe(true);
    expect(executor.getRemoteToolStatusLabel("custom_zotero_lookup", "zh")).toBe("正在查询 Zotero…");

    const callRes = await executor.execute("custom_zotero_lookup", { query: "Crawford Sobel" });
    expect(callRes.ok).toBe(true);
    expect((callRes.data as { hits: number }).hits).toBe(3);
    expect(seenMethods).toEqual(["tools/list", "tools/call"]);
  });

  it("matches folder paths, PDF filenames, hyphen/slash variants, and vault name in local search", () => {
    const terms = tokenizeVaultQuery("dufelab Sender-Receiver");
    expect(terms).toEqual(["dufelab", "sender", "receiver"]);

    // Folder path match (e.g. dufelab/Ambuehl2018_Sender_Receiver.pdf)
    const pdfScore = scoreVaultPathAndMetadata({
      terms,
      path: "dufelab/Ambuehl2018_Sender_Receiver.pdf",
      basename: "Ambuehl2018_Sender_Receiver",
      vaultName: "MyResearch",
    });
    expect(pdfScore).toBeGreaterThanOrEqual(17);

    // Vault name match when user searches the vault's own name
    const vaultScore = scoreVaultPathAndMetadata({
      terms: tokenizeVaultQuery("dufelab"),
      path: "Papers/Social Learning.md",
      basename: "Social Learning",
      vaultName: "dufelab",
    });
    expect(vaultScore).toBeGreaterThan(0);
  });
});

describe("Local-Mode Routing Transparency & Offline Localhost Guard", () => {
  it("separates tool bridge from model provider for on-device LLMs vs hosted coding CLIs", () => {
    const ollamaRoute = describeExecutionRoute(
      {
        ...DEFAULT_SETTINGS,
        engineMode: "builtin",
        activeLocalAi: "ollama",
        activeLocalAiLabel: "Ollama",
        model: "qwen2.5:14b",
        apiBaseUrl: "http://127.0.0.1:11434/v1",
      },
      "en",
    );
    expect(ollamaRoute.isOnDeviceOnly).toBe(true);
    expect(ollamaRoute.bridgeLabel).toContain("Local");
    expect(ollamaRoute.modelLabel).toContain("Ollama");
    expect(ollamaRoute.modelLabel).toContain("on-device");

    const claudeCliRoute = describeExecutionRoute(
      {
        ...DEFAULT_SETTINGS,
        engineMode: "external_mcp",
        activeLocalAi: "claude",
        activeLocalAiLabel: "Claude Code",
        mcpPort: 27124,
      },
      "en",
    );
    expect(claudeCliRoute.isOnDeviceOnly).toBe(false);
    expect(claudeCliRoute.bridgeLabel).toBe("Local MCP (127.0.0.1:27124)");
    expect(claudeCliRoute.modelLabel).toContain("hosted by Anthropic");
  });

  it("names the offline localhost backend cleanly, confirms no cloud fallback, and leaves note untouched", async () => {
    const dummySettings = {
      ...DEFAULT_SETTINGS,
      engineMode: "builtin" as const,
      activeLocalAi: "ollama" as const,
      activeLocalAiLabel: "Ollama",
      model: "qwen2.5:14b",
      apiBaseUrl: "http://127.0.0.1:11434/v1",
      cloudToken: "vs_should_never_be_used",
    };

    const errMsg = formatBackendRequestError({
      settings: dummySettings,
      isCloud: false,
      endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
      errOrStatus: new Error("ECONNREFUSED"),
      locale: "en",
    });
    expect(errMsg).toContain("Ollama");
    expect(errMsg).toContain("http://127.0.0.1:11434");
    expect(errMsg).toContain("Note left unchanged");
    expect(errMsg).toContain("no cloud fallback");

    // Verify tool executor never dispatches cloud tools when running in local mode even if a cloudToken is saved
    const vault = new MemoryVaultBridge();
    await vault.writeFile("Dummy.md", "Original private note content.");
    const store = new VersoStore({ settings: dummySettings }, async () => {});
    let cloudCalled = false;
    const executor = new VersoToolExecutor(store, vault, async () => {
      cloudCalled = true;
      return { ok: true, status: 200, json: {} };
    });
    const res = await executor.execute("web_search", { query: "test" }, { allowCloudTools: false });
    expect(res.ok).toBe(false);
    expect(cloudCalled).toBe(false);
    expect(await vault.readFile("Dummy.md")).toBe("Original private note content.");
  });

  it("safely passes prompts with triple backticks (```verso-map), $(), quotes, and CJK through /bin/sh", () => {
    const reviewPrompt = buildReviewPrompt({
      targetPath: "Untitled.md",
      writeMode: "suggestion",
      triggerThread: {
        id: "cmt_test_1",
        target: {
          kind: "markdown",
          path: "Untitled.md",
          anchorText: "@https://arxiv.org/abs/2611.33102 `inline` $(whoami) \"quoted\"",
          lineNumber: 0,
        },
        status: "working",
        messages: [
          {
            id: "msg_1",
            author: "human",
            text: "https://arxiv.org/abs/2611.33102 `inline` $(whoami) \"quoted\" 哦，我想知道这篇论文在讲什么",
            createdAt: 1,
          },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
    });
    // Confirm the prompt actually contains the odd-numbered triple backticks that previously broke /bin/sh
    expect(reviewPrompt).toContain("```verso-map");

    // 1. Standard double-quoted "{{prompt}}" template uses $VERSO_PROMPT cleanly
    const standardCmd = buildCliSpawnCommand(
      'node -e "process.stdout.write(process.argv[1])" "{{prompt}}"',
      { slug: "abcd1234", model: "claude", prompt: reviewPrompt, platform: "darwin" },
    );
    expect(standardCmd).toContain('"$VERSO_PROMPT"');
    const out1 = execSync(standardCmd, {
      env: { ...process.env, VERSO_PROMPT: reviewPrompt },
      encoding: "utf8",
    });
    expect(out1).toBe(reviewPrompt);

    // 2. Embedded prefix/suffix inside double quotes escapes backticks, $, ", and \
    const embeddedCmd = buildCliSpawnCommand(
      'node -e "process.stdout.write(process.argv[1])" "PRE:{{prompt}}:POST"',
      { slug: "abcd1234", model: "claude", prompt: reviewPrompt, platform: "darwin" },
    );
    const out2 = execSync(embeddedCmd, {
      env: { ...process.env, VERSO_PROMPT: reviewPrompt },
      encoding: "utf8",
    });
    expect(out2).toBe(`PRE:${reviewPrompt}:POST`);
  });
});

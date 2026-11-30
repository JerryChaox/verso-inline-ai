import { EditorView } from "@codemirror/view";
import { execFile } from "node:child_process";
import { MarkdownView, Notice, Plugin, TFile, normalizePath, requestUrl } from "obsidian";
import { VersoToolExecutor } from "./core/tools";
import { ObsidianVaultBridge } from "./core/vaultBridge";
import { registerVersoArtifactProcessor } from "./editor/artifactProcessor";
import { createVersoInlineExtension, versoRefreshEffect } from "./editor/inlineExtension";
import { BuiltinAgentRunner } from "./engine/builtinRunner";
import { VersoTaskCoordinator } from "./engine/coordinator";
import { VersoMcpServer } from "./engine/mcpServer";
import { VersoStore } from "./state/store";
import { VersoContextTriggers } from "./triggers/contextTriggers";
import { DEFAULT_VERSO_CLOUD_URL, PersistedData, TaskTarget } from "./types";
import { VersoSettingTab } from "./ui/settingsTab";

export default class ObsidianVersoPlugin extends Plugin {
  store!: VersoStore;
  vaultBridge!: ObsidianVaultBridge;
  toolExecutor!: VersoToolExecutor;
  builtinRunner!: BuiltinAgentRunner;
  mcpServer!: VersoMcpServer;
  coordinator!: VersoTaskCoordinator;
  triggers!: VersoContextTriggers;
  private statusBarEl: HTMLElement | null = null;
  private unsubscribeStore: (() => void) | null = null;

  async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PersistedData> | null;
    this.store = new VersoStore(saved, async (data) => {
      await this.saveData(data);
    });

    this.vaultBridge = new ObsidianVaultBridge(this.app);
    this.toolExecutor = new VersoToolExecutor(this.store, this.vaultBridge);
    this.builtinRunner = new BuiltinAgentRunner(this.store, this.toolExecutor);
    this.mcpServer = new VersoMcpServer(this.store, this.toolExecutor);
    this.coordinator = new VersoTaskCoordinator(
      this.store,
      this.builtinRunner,
      this.mcpServer,
    );

    // 1. Register CM6 inline @ extension
    this.registerEditorExtension(
      createVersoInlineExtension(this.app, this.store, {
        onSubmitDirective: ({ notePath, anchorText, instruction, lineNumber }) => {
          new Notice("Sent to Verso Agent");
          void this.coordinator.submitNewTask(
            {
              kind: "markdown",
              path: notePath,
              anchorText,
              lineNumber,
            },
            instruction,
          );
        },
        onReplyThread: (commentId, replyText) => {
          void this.coordinator.submitHumanReply(commentId, replyText);
        },
        onResolveThread: (commentId) => {
          this.store.resolveThread(commentId);
        },
        onReviewSuggestion: (suggestionId, decision) => {
          void this.toolExecutor.reviewSuggestion(suggestionId, decision).then((res) => {
            if (!res.ok) new Notice(`Verso: ${res.error}`);
          });
        },
      }),
    );

    // 2. Register Verso Artifact renderer (` ```verso-artifact `)
    registerVersoArtifactProcessor(
      this.app,
      (lang, handler) => this.registerMarkdownCodeBlockProcessor(lang, handler),
      (handler) => this.registerDomEvent(window, "message", handler),
    );

    // 3. Register Canvas, PDF, Reading View, and File Explorer triggers
    this.triggers = new VersoContextTriggers(this, this.app, this.store, {
      onDispatchTask: async (target: TaskTarget, instruction: string) => {
        new Notice("Sent to Verso Agent");
        await this.coordinator.submitNewTask(target, instruction);
      },
      ensureCompanionNote: async (sourcePath: string, heading: string) => {
        const folder = this.store.settings.companionNoteFolder.replace(/\/+$/, "");
        const base =
          sourcePath
            .split("/")
            .pop()
            ?.replace(/\.[^.]+$/, "") || "notes";
        const notePath = normalizePath(`${folder}/${base} - Notes.md`);
        const existing = await this.vaultBridge.readFile(notePath);
        if (existing === null) {
          await this.vaultBridge.writeFile(
            notePath,
            `# ${heading}\n\nSource: [[${sourcePath}]]\n\n`,
          );
        }
        return notePath;
      },
    });
    this.triggers.registerAll();

    // 4. Minimal status bar pill (only shows working state or compact Pro status)
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("verso-statusbar-pill");

    // 5. Commands & hotkeys
    this.addCommand({
      id: "ask-agent",
      name: "@ Ask Verso Agent (active note, selection, Canvas, or PDF)",
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "2" }],
      callback: () => {
        void this.triggers.triggerFromActiveView();
      },
    });

    this.addCommand({
      id: "accept-all-suggestions",
      name: "Accept all pending Verso suggestions in current note",
      callback: async () => {
        const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
        if (!file) return;
        const pending = this.store.getPendingSuggestions(file.path);
        for (const s of pending) {
          await this.toolExecutor.reviewSuggestion(s.id, "accept");
        }
        new Notice(`Accepted ${pending.length} Verso suggestion(s).`);
      },
    });

    this.addCommand({
      id: "reject-all-suggestions",
      name: "Reject all pending Verso suggestions in current note",
      callback: async () => {
        const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
        if (!file) return;
        const pending = this.store.getPendingSuggestions(file.path);
        for (const s of pending) {
          await this.toolExecutor.reviewSuggestion(s.id, "reject");
        }
        new Notice(`Rejected ${pending.length} Verso suggestion(s).`);
      },
    });

    // 7. Register obsidian://verso-auth deep link for zero-config paid activation
    this.registerObsidianProtocolHandler("verso-auth", async (params) => {
      const token = (params.token ?? "").trim();
      const cloudUrl = (params.cloud ?? "").trim();
      if (!token) {
        new Notice("Verso Pro activation link is missing a token.");
        return;
      }
      await this.activateVersoCloud(token, cloudUrl || undefined);
    });

    // 8. Settings tab
    this.addSettingTab(
      new VersoSettingTab(this.app, this, this.store, this.mcpServer, {
        onActivateCloud: (token, cloudUrl) => this.activateVersoCloud(token, cloudUrl),
        onRefreshCloudBalance: () => this.refreshCloudBalance(),
        onSignOutCloud: () => this.signOutVersoCloud(),
        onSyncPiMcp: () => this.syncPiAgentMcp(),
      }),
    );

    // 9. Refresh open CM6 editors & status bar whenever store changes
    this.unsubscribeStore = this.store.subscribe(() => {
      this.refreshOpenEditors();
      this.updateStatusBar();
    });

    // 10. Start Local MCP Server if enabled
    if (this.store.settings.mcpEnabled) {
      try {
        await this.mcpServer.start();
      } catch (err) {
        new Notice(
          `Verso MCP failed to bind :${this.store.settings.mcpPort}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.updateStatusBar();
  }

  async activateVersoCloud(token: string, cloudUrlOverride?: string): Promise<boolean> {
    const cloudUrl = (
      cloudUrlOverride ||
      this.store.settings.cloudWorkerUrl ||
      DEFAULT_VERSO_CLOUD_URL
    ).replace(/\/+$/, "");

    try {
      const res = await requestUrl({
        url: `${cloudUrl}/v1/me/usage`,
        method: "GET",
        headers: { Authorization: `Bearer ${token.trim()}` },
        throw: false,
      });
      if (res.status !== 200) {
        new Notice(`Verso Pro activation failed (HTTP ${res.status}). Check your token.`);
        return false;
      }
      const json = res.json as {
        user?: { email?: string; plan?: string; balanceUsd?: number };
      };
      const email = json.user?.email ?? "";
      const plan = json.user?.plan ?? "pro";
      const balanceUsd = typeof json.user?.balanceUsd === "number" ? json.user.balanceUsd : 0;

      // Zero-config paid default: automatically switch to Verso Cloud mode!
      this.store.updateSettings({
        engineMode: "verso_cloud",
        cloudWorkerUrl: cloudUrl,
        cloudToken: token.trim(),
        cachedUserEmail: email,
        cachedPlan: plan,
        cachedBalanceUsd: balanceUsd,
      });

      if (this.store.settings.preferPiAgentOnCloud) {
        await this.syncPiAgentMcp();
      }

      const statusMsg =
        plan === "unlimited_pro"
          ? `✓ Verso Pro 无限量已激活 (${email || "Pro"})`
          : `✓ Verso Pro activated (${email || plan} · $${balanceUsd.toFixed(2)} balance)`;
      new Notice(statusMsg);
      return true;
    } catch (err) {
      new Notice(
        `Verso Pro activation error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async refreshCloudBalance(): Promise<void> {
    const token = this.store.settings.cloudToken.trim();
    if (!token) return;
    await this.activateVersoCloud(token, this.store.settings.cloudWorkerUrl);
  }

  signOutVersoCloud(): void {
    this.store.updateSettings({
      cloudToken: "",
      cachedUserEmail: "",
      cachedPlan: "",
      cachedBalanceUsd: null,
      engineMode: "builtin",
    });
    new Notice("Signed out of Verso Cloud.");
  }

  async syncPiAgentMcp(): Promise<void> {
    const localMcp = this.mcpServer.getEndpointUrl();
    const cloudBase = (this.store.settings.cloudWorkerUrl || DEFAULT_VERSO_CLOUD_URL).replace(
      /\/+$/,
      "",
    );
    const runPi = (args: string[]) =>
      new Promise<void>((resolve) => {
        execFile("/opt/homebrew/bin/pi", args, { env: process.env }, () => resolve());
      });

    await runPi([
      "mcp",
      "add",
      "obsidian-verso",
      "--url",
      localMcp,
      "--exposure",
      "direct",
      "--description",
      "Obsidian Verso live note & canvas collaboration tools",
    ]);
    await runPi([
      "mcp",
      "add",
      "verso-cloud",
      "--url",
      `${cloudBase}/mcp`,
      "--bearer-token-env-var",
      "VERSO_CLOUD_TOKEN",
      "--exposure",
      "direct",
      "--description",
      "Verso Cloud research tools (arXiv, web search, PDF vision, R2 artifacts)",
    ]);
    this.store.updateSettings({
      wakeupMode: "cli",
      mcpEnabled: true,
      cliCommandTemplate:
        '/opt/homebrew/bin/pi --print --session-id "verso-{{slug}}" --model "{{model}}" "{{prompt}}"',
    });
    new Notice("Synced obsidian-verso + verso-cloud MCP servers into Pi Agent.");
  }

  onunload(): void {
    this.unsubscribeStore?.();
    this.triggers?.hideFloatingPill();
    void this.mcpServer?.stop();
    void this.store?.flushSave();
  }

  private refreshOpenEditors(): void {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) continue;
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      if (cm) {
        cm.dispatch({ effects: versoRefreshEffect.of(undefined) });
      }
    }
  }

  private updateStatusBar(): void {
    if (!this.statusBarEl) return;
    const workingCount = this.store.threads.filter((t) => t.status === "working").length;
    if (workingCount > 0) {
      this.statusBarEl.setText(`✦ Verso working (${workingCount})…`);
      return;
    }
    if (this.store.settings.engineMode === "verso_cloud") {
      if (this.store.settings.cachedPlan === "unlimited_pro") {
        this.statusBarEl.setText("✦ Verso Pro · 无限量");
        return;
      }
      const bal =
        this.store.settings.cachedBalanceUsd !== null
          ? ` · $${this.store.settings.cachedBalanceUsd.toFixed(2)}`
          : "";
      this.statusBarEl.setText(`✦ Verso${bal}`);
      return;
    }
    this.statusBarEl.setText("✦ Verso");
  }
}

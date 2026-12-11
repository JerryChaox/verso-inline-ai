import { EditorView } from "@codemirror/view";
import {
  FileSystemAdapter,
  MarkdownView,
  Menu,
  Notice,
  Platform,
  Plugin,
  normalizePath,
  requestUrl,
} from "obsidian";
import {
  describeEngineForFeedback,
  FeedbackEnvironment,
  FeedbackSentiment,
  redactErrorForFeedback,
} from "./core/feedback";
import { formatPdfRect } from "./core/pdfSubpath";
import { describeExecutionRoute } from "./core/routingInfo";
import { VersoToolExecutor } from "./core/tools";
import { ObsidianVaultBridge } from "./core/vaultBridge";
import { registerVersoArtifactProcessor } from "./editor/artifactProcessor";
import { createVersoInlineExtension, versoRefreshEffect } from "./editor/inlineExtension";
import { registerVersoMapProcessor, versoMapHighlightExtension } from "./editor/mapProcessor";
import { BuiltinAgentRunner } from "./engine/builtinRunner";
import { VersoTaskCoordinator } from "./engine/coordinator";
import {
  ConnectionTestResult,
  HttpProbeFn,
  registerLocalCliMcp,
  scanLocalAiEnvironment,
  testLocalCliConnection,
  testLocalLlmConnection,
} from "./engine/localDetector";
import { cloudMcpMounts, removeStaleMcpConfigs, VersoMcpServer } from "./engine/mcpServer";
import { getLocale, t } from "./i18n";
import { VersoStore } from "./state/store";
import { VersoContextTriggers } from "./triggers/contextTriggers";
import { VersoPdfBridge } from "./triggers/pdfBridge";
import {
  DEFAULT_VERSO_CLOUD_URL,
  DetectedCliAgent,
  DetectedHttpService,
  LocalScanResult,
  PersistedData,
  TaskTarget,
} from "./types";
import { FeedbackModal } from "./ui/feedbackModal";
import { VersoQuotaModal } from "./ui/quotaModal";
import { SettingsTabSection, VersoSettingTab } from "./ui/settingsTab";

function createObsidianHttpProbe(): HttpProbeFn {
  return async (url: string) => {
    try {
      const res = await requestUrl({ url, method: "GET", throw: false });
      let parsed: unknown = null;
      try {
        parsed = res.json;
      } catch {
        parsed = null;
      }
      return { status: res.status, json: parsed };
    } catch {
      return null;
    }
  };
}

export default class ObsidianVersoPlugin extends Plugin {
  store!: VersoStore;
  vaultBridge!: ObsidianVaultBridge;
  toolExecutor!: VersoToolExecutor;
  builtinRunner!: BuiltinAgentRunner;
  mcpServer!: VersoMcpServer;
  coordinator!: VersoTaskCoordinator;
  triggers!: VersoContextTriggers;
  pdfBridge!: VersoPdfBridge;
  private settingTab: VersoSettingTab | null = null;
  private statusBarEl: HTMLElement | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private httpProbe: HttpProbeFn = createObsidianHttpProbe();

  async onload(): Promise<void> {
    removeStaleMcpConfigs();
    const saved = (await this.loadData()) as Partial<PersistedData> | null;
    this.store = new VersoStore(saved, async (data) => {
      await this.saveData(data);
    });

    this.vaultBridge = new ObsidianVaultBridge(this.app);
    this.toolExecutor = new VersoToolExecutor(
      this.store,
      this.vaultBridge,
      async (url, token, body) => {
        const res = await requestUrl({
          url,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body,
          throw: false,
        });
        let parsed: unknown;
        try {
          parsed = res.json;
        } catch {
          parsed = null;
        }
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: parsed };
      },
    );
    this.builtinRunner = new BuiltinAgentRunner(this.store, this.toolExecutor, {
      pluginVersion: this.manifest.version,
      onQuotaExhausted: (plan) => this.openQuotaExhaustedModal(plan),
      onOpenCloudSettings: () => this.openPluginSettings("cloud"),
    });
    this.mcpServer = new VersoMcpServer(this.store, this.toolExecutor, {
      vaultPath: this.getVaultBasePath(),
      onNotice: (message) => new Notice(message),
      postWebhook: async (url, body) => {
        const res = await requestUrl({
          url,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          throw: false,
        });
        return { ok: res.status >= 200 && res.status < 300, status: res.status };
      },
    });
    this.coordinator = new VersoTaskCoordinator(
      this.store,
      this.builtinRunner,
      this.mcpServer,
    );

    // 1. Register CM6 inline @ extension
    this.registerEditorExtension(
      createVersoInlineExtension(this.app, this.store, {
        onSubmitDirective: ({ notePath, anchorText, instruction, lineNumber }) => {
          new Notice(t("noticeSent"));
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
        onFeedbackForError: (thread) => {
          const path = thread.target.path;
          const name = path.split("/").pop() ?? path;
          this.openFeedback({
            sentiment: "issue",
            context: redactErrorForFeedback(thread.lastError ?? "", [
              this.getVaultBasePath(),
              path,
              name,
              name.replace(/\.[^.]+$/, ""),
            ]),
          });
        },
        onReviewSuggestion: (suggestionId, decision) => {
          const suggestion = this.store.suggestions.find((s) => s.id === suggestionId);
          const triggerKind = this.resolveSuggestionTriggerKind(suggestion?.commentId);
          void this.toolExecutor.reviewSuggestion(suggestionId, decision).then((res) => {
            if (!res.ok) {
              new Notice(`Verso: ${res.error}`);
            } else {
              void this.sendCloudFeedback(
                decision === "accept" ? "diff_accepted" : "diff_rejected",
                triggerKind,
                decision,
                undefined,
                suggestion?.commentId,
              );
            }
          });
        },
      }),
    );

    // 2. Register Verso Artifact renderer (` ```verso-artifact `) & Interactive Map (` ```verso-map `)
    registerVersoArtifactProcessor(
      this.app,
      (lang, handler) => this.registerMarkdownCodeBlockProcessor(lang, handler),
      (handler) => this.registerDomEvent(window, "message", handler),
    );
    this.registerEditorExtension(versoMapHighlightExtension);
    registerVersoMapProcessor(
      this.app,
      (lang, handler) => this.registerMarkdownCodeBlockProcessor(lang, handler),
    );

    // 3. Register PDF Split-Screen Linking, Region Crop, and Bidirectional Jump Bridge
    const ensureCompanionNote = async (sourcePath: string, heading: string) => {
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
    };

    this.pdfBridge = new VersoPdfBridge(this, this.app, this.store, {
      ensureCompanionNote,
      onAskAiFromPdf: (payload) => {
        this.triggers.openPdfFigurePrompt({
          targetNotePath: payload.targetNotePath,
          pdfPath: payload.pdfPath,
          page: payload.page,
          pdfRect: payload.rect ? formatPdfRect(payload.rect) : undefined,
          clipImagePath: payload.clipImagePath,
          insertedAnchor: payload.insertedAnchor,
        });
      },
    });
    this.pdfBridge.registerAll();

    // 4. Register Canvas, PDF, Reading View, and File Explorer triggers
    this.triggers = new VersoContextTriggers(this, this.app, this.store, {
      onDispatchTask: async (target: TaskTarget, instruction: string) => {
        new Notice(t("noticeSent"));
        await this.coordinator.submitNewTask(target, instruction);
      },
      ensureCompanionNote,
      resolvePdfTargetNote: async (pdfFile) => {
        const res = await this.pdfBridge.resolveTargetMarkdownNote(pdfFile);
        return res.path;
      },
      extractPdfSelectionRect: (sel, pageNum) =>
        this.pdfBridge.extractSelectionPdfRect(sel, pageNum),
      onClipPdfSelection: async (pdfFile, pageNum, selectedText, domSel, precomputedRect) => {
        await this.pdfBridge.clipSelectionToNote(
          pdfFile,
          pageNum,
          selectedText,
          domSel,
          precomputedRect,
        );
      },
    });
    this.triggers.registerAll();

    // 4. Clickable status bar pill with native Obsidian Quick Switcher menu
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("verso-statusbar-pill");
    this.statusBarEl.setAttr("aria-label", t("statusSwitchTitle"));
    this.registerDomEvent(this.statusBarEl, "click", (ev: MouseEvent) => {
      this.openQuickSwitcherMenu(ev);
    });

    // 5. Commands
    this.addCommand({
      id: "open-feedback",
      name: t("commandOpenFeedback"),
      callback: () => this.openFeedback(),
    });
    this.store.setFeedbackPromptHandler(() => this.showFeedbackPrompt());

    this.addCommand({
      id: "ask-agent",
      name: t("cmdAskAgent"),
      callback: () => {
        void this.triggers.triggerFromActiveView();
      },
    });

    this.addCommand({
      id: "crop-pdf-figure",
      name: t("cmdCropPdfFigure"),
      callback: () => {
        this.pdfBridge.toggleCropMode();
      },
    });

    this.addCommand({
      id: "generate-interactive-map",
      name: t("cmdGenerateMap"),
      callback: () => {
        void this.triggers.triggerGenerateInteractiveMap();
      },
    });

    this.addCommand({
      id: "accept-all-suggestions",
      name: t("cmdAcceptAll"),
      callback: async () => {
        const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
        if (!file) return;
        const pending = this.store.getPendingSuggestions(file.path);
        for (const s of pending) {
          await this.toolExecutor.reviewSuggestion(s.id, "accept");
        }
        new Notice(t("noticeAccepted", { count: pending.length }));
      },
    });

    this.addCommand({
      id: "reject-all-suggestions",
      name: t("cmdRejectAll"),
      callback: async () => {
        const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
        if (!file) return;
        const pending = this.store.getPendingSuggestions(file.path);
        for (const s of pending) {
          await this.toolExecutor.reviewSuggestion(s.id, "reject");
        }
        new Notice(t("noticeRejected", { count: pending.length }));
      },
    });

    // 6. Register obsidian://verso-auth deep link for zero-config paid activation
    this.registerObsidianProtocolHandler("verso-auth", async (params) => {
      const token = (params.token ?? "").trim();
      const cloudUrl = (params.cloud ?? "").trim();
      if (!token) {
        new Notice(t("noticeMissingToken"));
        return;
      }
      await this.activateVersoCloud(token, cloudUrl || undefined);
    });

    // 7. Settings tab
    this.settingTab = new VersoSettingTab(this.app, this, this.store, this.mcpServer, {
      onActivateCloud: (token, cloudUrl) => this.activateVersoCloud(token, cloudUrl),
      onRefreshCloudBalance: () => this.refreshCloudBalance(),
      onSignOutCloud: () => this.signOutVersoCloud(),
      onUseCloud: () => this.useVersoCloud(),
      onStartCloudTrial: () => this.startCloudTrial(),
      onUseByok: () => this.useByok(),
      onScanLocalAi: () => this.scanLocalAi(),
      onUseLocalLlm: (svc, model) => this.useLocalLlm(svc, model),
      onConnectLocalCli: (agent) => this.connectLocalCli(agent),
      onTestActiveLocal: () => this.testActiveLocal(),
      getActiveEngineSummary: () => this.getActiveEngineSummary(),
      onOpenFeedback: () => this.openFeedback(),
    });
    this.addSettingTab(this.settingTab);

    // 8. Refresh open CM6 editors & status bar whenever store changes
    this.unsubscribeStore = this.store.subscribe(() => {
      this.refreshOpenEditors();
      this.updateStatusBar();
    });

    // 9. Start Local MCP Server if enabled
    if (this.store.settings.mcpEnabled) {
      try {
        await this.mcpServer.start();
      } catch (err) {
        new Notice(
          t("noticeMcpBindFail", {
            port: this.store.settings.mcpPort,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }

    this.updateStatusBar();

    if (!this.store.settings.onboardingShown) {
      this.app.workspace.onLayoutReady(() => this.showOnboardingNotice());
    }
  }

  /** Fresh installs only, once: a local, non-modal hint on how to start. No network. */
  private showOnboardingNotice(): void {
    this.store.updateSettings({ onboardingShown: true });
    const notice = new Notice(
      createFragment((frag) => {
        frag.appendText(t("noticeOnboarding"));
        const link = frag.createEl("a", { text: t("noticeOnboardingLink"), href: "#" });
        link.addEventListener("click", (ev) => {
          ev.preventDefault();
          notice.hide();
          this.openPluginSettings();
        });
      }),
      20000,
    );
  }

  async startCloudTrial(): Promise<boolean> {
    const claim = await this.builtinRunner.startCloudTrial();
    if (!claim.ok) {
      if (claim.message) new Notice(claim.message);
      return false;
    }
    this.useVersoCloud();
    new Notice(t("noticeTrialReady"));
    return true;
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
        new Notice(t("noticeActivateFailed", { status: res.status }));
        return false;
      }
      const json = res.json as {
        user?: {
          id?: string;
          email?: string;
          plan?: string;
          runsRemaining?: number;
          balanceUsd?: number;
        };
      };
      const email = json.user?.email ?? "";
      const plan = json.user?.plan ?? "pack_1000";
      const balanceUsd = typeof json.user?.balanceUsd === "number" ? json.user.balanceUsd : 0;
      const runsRemaining =
        typeof json.user?.runsRemaining === "number" ? json.user.runsRemaining : null;

      this.store.updateSettings({
        engineMode: "verso_cloud",
        builtinProvider: "openai",
        model: "verso-cloud",
        activeLocalAi: "none",
        activeLocalAiLabel: "",
        preferPiAgentOnCloud: false,
        cloudWorkerUrl: cloudUrl,
        cloudToken: token.trim(),
        cachedUserId: json.user?.id ?? this.store.settings.cachedUserId,
        cachedUserEmail: email,
        cachedPlan: plan,
        cachedBalanceUsd: balanceUsd,
        cachedRunsRemaining: runsRemaining,
      });

      const statusMsg =
        runsRemaining !== null
          ? t("cloudStatusRuns", { label: email || "Verso Cloud", runs: runsRemaining })
          : plan === "unlimited_pro"
            ? t("noticeActivateOkUnlimited", { email: email || "Pro" })
            : t("noticeActivateOkBalance", {
                email: email || plan,
                balance: balanceUsd.toFixed(2),
              });
      new Notice(statusMsg);
      return true;
    } catch (err) {
      new Notice(
        t("noticeActivateError", {
          error: err instanceof Error ? err.message : String(err),
        }),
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
    const s = this.store.settings;
    // A trial token is the only key to its remaining runs: the same install cannot claim another.
    if (s.cachedPlan === "trial" && s.cloudToken.trim()) {
      const copied = t("noticeTrialTokenCopied", { runs: s.cachedRunsRemaining ?? "?" });
      navigator.clipboard.writeText(s.cloudToken.trim()).then(
        () => new Notice(copied),
        () => new Notice(t("noticeTrialTokenCopyFailed")),
      );
    }
    this.store.updateSettings({
      cloudToken: "",
      cachedUserEmail: "",
      cachedPlan: "",
      cachedBalanceUsd: null,
      cachedRunsRemaining: null,
      engineMode: "builtin",
      activeLocalAi: "none",
      activeLocalAiLabel: "",
    });
    new Notice(t("noticeSignedOut"));
  }

  useVersoCloud(): void {
    this.store.updateSettings({
      engineMode: "verso_cloud",
      builtinProvider: "openai",
      model: "verso-cloud",
      activeLocalAi: "none",
      activeLocalAiLabel: "",
      preferPiAgentOnCloud: false,
    });
  }

  useByok(): void {
    this.store.updateSettings({
      engineMode: "builtin",
      activeLocalAi: "none",
      activeLocalAiLabel: "",
      preferPiAgentOnCloud: false,
    });
  }

  async scanLocalAi(): Promise<LocalScanResult> {
    const result = await scanLocalAiEnvironment({
      ollamaBaseUrl: this.store.settings.ollamaBaseUrl,
      lmStudioBaseUrl: this.store.settings.lmStudioBaseUrl,
      probeFn: this.httpProbe,
    });
    this.store.updateSettings({ lastLocalScan: result });
    return result;
  }

  useLocalLlm(service: DetectedHttpService, model: string): void {
    this.store.updateSettings({
      engineMode: "builtin",
      builtinProvider: "openai",
      apiBaseUrl: service.apiBaseUrl,
      apiKey: "",
      model,
      activeLocalAi: service.id,
      activeLocalAiLabel: service.name,
      preferPiAgentOnCloud: false,
    });
    new Notice(t("noticeLocalLlmSwitched", { name: service.name, model }));
  }

  async connectLocalCli(agent: DetectedCliAgent): Promise<boolean> {
    if (!this.store.settings.mcpEnabled || !this.mcpServer.isRunning()) {
      this.store.updateSettings({ mcpEnabled: true });
      try {
        await this.mcpServer.start();
      } catch (err) {
        new Notice(
          t("noticeMcpBindFail", {
            port: this.store.settings.mcpPort,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return false;
      }
    }

    const reg = await registerLocalCliMcp(
      agent,
      this.mcpServer.getEndpointUrl(),
      this.store.settings.mcpAuthToken,
    );

    this.store.updateSettings({
      engineMode: "external_mcp",
      wakeupMode: "cli",
      mcpEnabled: true,
      preferPiAgentOnCloud: false,
      activeLocalAi: agent.id,
      activeLocalAiLabel: agent.name,
      cliCommandTemplate: reg.commandTemplate,
    });

    if (reg.ok) {
      new Notice(t("noticeConnectOk", { name: agent.name, port: this.store.settings.mcpPort }));
    } else {
      new Notice(t("noticeConnectWarn", { name: agent.name, detail: reg.detail }));
    }
    return reg.ok;
  }

  async testActiveLocal(): Promise<ConnectionTestResult> {
    const s = this.store.settings;
    if (s.activeLocalAi === "ollama") {
      return testLocalLlmConnection("ollama", s.ollamaBaseUrl, this.httpProbe);
    }
    if (s.activeLocalAi === "lmstudio") {
      return testLocalLlmConnection("lmstudio", s.lmStudioBaseUrl, this.httpProbe);
    }
    const cli = s.lastLocalScan?.cliAgents.find((c) => c.id === s.activeLocalAi);
    if (cli) {
      return testLocalCliConnection(cli, this.mcpServer.getHealthUrl(), this.httpProbe);
    }
    return { ok: false, latencyMs: 0, detail: "No active local AI selected" };
  }

  private getVaultBasePath(): string | undefined {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : undefined;
  }

  private getFeedbackEnvironment(): FeedbackEnvironment {
    return {
      engineMode: describeEngineForFeedback(this.store.settings),
      pluginVersion: this.manifest.version,
      os: Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "Desktop",
      locale: getLocale(),
    };
  }

  openFeedback(options: { sentiment?: FeedbackSentiment; context?: string } = {}): void {
    new FeedbackModal(this.app, {
      cloudBaseUrl: (this.store.settings.cloudWorkerUrl || DEFAULT_VERSO_CLOUD_URL).replace(/\/+$/, ""),
      environment: this.getFeedbackEnvironment(),
      ...options,
    }).open();
  }

  /** One-time, non-modal hint after a few local wins; only a click opens the Feedback window. */
  private showFeedbackPrompt(): void {
    const fragment = createFragment((frag) => {
      frag.createSpan({ text: `${t("noticeFeedbackPrompt")} ` });
      const action = frag.createEl("a", { text: t("noticeFeedbackPromptAction"), href: "#" });
      action.addEventListener("click", (ev) => {
        ev.preventDefault();
        this.openFeedback();
      });
    });
    new Notice(fragment, 15000);
  }

  getActiveEngineSummary(): string {
    const s = this.store.settings;
    if (s.activeLocalAi === "ollama" || s.activeLocalAi === "lmstudio") {
      return `${s.activeLocalAiLabel || s.activeLocalAi} · ${s.model} · ${t("summaryOnDevice")}`;
    }
    if (s.activeLocalAi !== "none") {
      const name = `${s.activeLocalAiLabel || s.activeLocalAi} · ${t("summaryLocalDirect")}`;
      const mounts = cloudMcpMounts(s);
      return mounts.claude || mounts.codex ? `${name} · ${t("summaryResearchMcp")}` : name;
    }
    if (s.engineMode === "verso_cloud") {
      if (s.cachedRunsRemaining !== null) {
        return t("statusCloudRuns", { runs: s.cachedRunsRemaining }).replace(/^✦\s*/, "");
      }
      if (!s.cloudToken.trim() && !s.trialClaimed) {
        return t("statusCloudTrialReady").replace(/^✦\s*/, "");
      }
      return t("tabCloud");
    }
    if (s.engineMode === "external_mcp") return t("summaryExternalMcp", { port: s.mcpPort });
    return `${t("byokName")} · ${s.model}`;
  }

  private openQuickSwitcherMenu(ev: MouseEvent): void {
    const menu = new Menu();
    const s = this.store.settings;
    const route = describeExecutionRoute(s, getLocale());

    // Show tool bridge & model routing as separate labels right at the top of the menu
    menu.addItem((item) => {
      item.setTitle(`${t("routeBridgePrefix")}: ${route.bridgeLabel}`).setDisabled(true);
    });
    menu.addItem((item) => {
      item.setTitle(`${t("routeModelPrefix")}: ${route.modelLabel}`).setDisabled(true);
    });
    menu.addSeparator();

    const isCloud = s.engineMode === "verso_cloud" && s.activeLocalAi === "none";
    const cloudMenuLabel =
      s.cachedRunsRemaining !== null
        ? t("statusCloudRuns", { runs: s.cachedRunsRemaining }).replace(/^✦\s*/, "")
        : !s.cloudToken.trim() && !s.trialClaimed
          ? t("statusCloudTrialReady").replace(/^✦\s*/, "")
          : t("tabCloud");

    menu.addItem((item) => {
      item
        .setTitle(`${isCloud ? "✓ " : ""}${cloudMenuLabel}`)
        .onClick(() => {
          this.useVersoCloud();
        });
    });

    const scan = s.lastLocalScan;
    if (scan) {
      for (const svc of scan.httpServices) {
        if (!svc.available || svc.models.length === 0) continue;
        const active = s.activeLocalAi === svc.id;
        const model = active ? s.model : svc.models[0];
        menu.addItem((item) => {
          item
            .setTitle(`${active ? "✓ " : ""}${svc.name} (${model})`)
            .onClick(() => {
              this.useLocalLlm(svc, model);
            });
        });
      }

      for (const agent of scan.cliAgents) {
        if (!agent.installed) continue;
        const active = s.activeLocalAi === agent.id;
        menu.addItem((item) => {
          item
            .setTitle(`${active ? "✓ " : ""}${agent.name} (MCP)`)
            .onClick(() => {
              void this.connectLocalCli(agent);
            });
        });
      }
    }

    const isByok = s.engineMode === "builtin" && s.activeLocalAi === "none";
    menu.addItem((item) => {
      item
        .setTitle(`${isByok ? "✓ " : ""}${t("byokName")}`)
        .onClick(() => {
          this.useByok();
        });
    });

    menu.addSeparator();
    menu.addItem((item) => {
      item.setTitle(t("statusOpenSettings")).onClick(() => {
        this.openPluginSettings();
      });
    });

    menu.showAtMouseEvent(ev);
  }

  private openPluginSettings(section?: SettingsTabSection): void {
    if (section && this.settingTab) {
      this.settingTab.selectTab(section);
    }
    const settingManager = (
      this.app as unknown as {
        setting?: { open?: () => void; openTabById?: (id: string) => void };
      }
    ).setting;
    settingManager?.open?.();
    settingManager?.openTabById?.(this.manifest.id);
  }

  private openQuotaExhaustedModal(plan: string): void {
    const s = this.store.settings;
    const cloudBase = (s.cloudWorkerUrl || DEFAULT_VERSO_CLOUD_URL).replace(/\/+$/, "");
    const params = new URLSearchParams({
      lang: getLocale(),
      src: "exhausted",
    });
    if (s.cachedUserId) params.set("trial", s.cachedUserId);
    const activateUrl = `${cloudBase}/activate?${params.toString()}`;

    const modal = new VersoQuotaModal(this.app, {
      plan,
      activateUrl,
      onChooseTopUp: () => {
        // User opened Stripe top-up / upgrade page; page_view is recorded server-side
      },
      onChooseLocalAi: () => {
        void this.sendCloudFeedback("switched_to_local", undefined, "local_ai", "exhausted_modal");
        this.openPluginSettings("local");
      },
    });
    modal.open();
  }

  private resolveSuggestionTriggerKind(commentId?: string): string {
    if (!commentId) return "inline_at";
    const thread = this.store.threads.find((th) => th.id === commentId);
    if (!thread) return "inline_at";
    if (thread.target.kind === "pdf") {
      return thread.target.pdfClipImagePath ? "pdf_figure" : "pdf_selection";
    }
    if (thread.target.kind === "canvas") return "canvas";
    if (thread.target.kind === "files") return "files";
    return "inline_at";
  }

  /**
   * Strictly Cloud-only lightweight feedback (Diff Accept/Reject & exit-to-local).
   * Never sends anything in Local AI or BYOK modes, and never transmits note text.
   */
  private async sendCloudFeedback(
    eventName: "diff_accepted" | "diff_rejected" | "switched_to_local",
    triggerKind?: string,
    decision?: string,
    source?: string,
    taskId?: string,
  ): Promise<void> {
    const s = this.store.settings;
    if (s.engineMode !== "verso_cloud") return;
    const token = s.cloudToken.trim();
    if (!token) return;
    const cloudBase = (s.cloudWorkerUrl || DEFAULT_VERSO_CLOUD_URL).replace(/\/+$/, "");
    const os = Platform.isMacOS
      ? "macos"
      : Platform.isWin
        ? "windows"
        : Platform.isLinux
          ? "linux"
          : "desktop";
    try {
      await requestUrl({
        url: `${cloudBase}/v1/events/feedback`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          eventName,
          taskId,
          triggerKind,
          decision,
          source,
          pluginVersion: this.manifest.version,
          locale: getLocale(),
          os,
        }),
        throw: false,
      });
    } catch {
      // Non-blocking best-effort feedback
    }
  }

  onunload(): void {
    this.unsubscribeStore?.();
    this.triggers?.hideFloatingPill();
    this.pdfBridge?.dispose();
    void this.mcpServer?.stop();
    void this.store?.flushSave();
    removeStaleMcpConfigs();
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
    const s = this.store.settings;
    const route = describeExecutionRoute(s, getLocale());
    this.statusBarEl.setAttribute(
      "aria-label",
      `${t("routeBridgePrefix")}: ${route.bridgeLabel} · ${t("routeModelPrefix")}: ${route.modelLabel}`,
    );
    const workingCount = this.store.threads.filter((tItem) => tItem.status === "working").length;
    if (workingCount > 0) {
      this.statusBarEl.setText(t("statusWorking", { count: workingCount }));
      return;
    }
    if (s.activeLocalAi === "ollama" || s.activeLocalAi === "lmstudio") {
      this.statusBarEl.setText(`✦ ${s.activeLocalAiLabel || s.activeLocalAi} (${s.model}) ▾`);
      return;
    }
    if (s.activeLocalAi !== "none") {
      this.statusBarEl.setText(`✦ ${s.activeLocalAiLabel || s.activeLocalAi} ▾`);
      return;
    }
    if (s.engineMode === "verso_cloud") {
      if (s.cachedRunsRemaining !== null) {
        this.statusBarEl.setText(`${t("statusCloudRuns", { runs: s.cachedRunsRemaining })} ▾`);
        return;
      }
      if (!s.cloudToken.trim() && !s.trialClaimed) {
        this.statusBarEl.setText(`${t("statusCloudTrialReady")} ▾`);
        return;
      }
      if (s.cachedPlan === "unlimited_pro") {
        this.statusBarEl.setText(`${t("statusCloudUnlimited")} ▾`);
        return;
      }
      this.statusBarEl.setText(`${t("statusCloudDefault")} ▾`);
      return;
    }
    this.statusBarEl.setText(`${t("statusByok", { model: s.model })} ▾`);
  }
}

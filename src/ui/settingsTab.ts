import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { DISCORD_INVITE_URL } from "../core/feedback";
import { describeExecutionRoute } from "../core/routingInfo";
import { ConnectionTestResult } from "../engine/localDetector";
import { VersoMcpServer } from "../engine/mcpServer";
import { getLocale, t } from "../i18n";
import { VersoStore } from "../state/store";
import {
  BuiltinProvider,
  DEFAULT_VERSO_CLOUD_URL,
  DetectedCliAgent,
  DetectedHttpService,
  LocalScanResult,
  WakeupMode,
} from "../types";

type SettingsTabSection = "cloud" | "local" | "advanced";

export interface SettingsTabCallbacks {
  onActivateCloud: (token: string, cloudUrl?: string) => Promise<boolean>;
  onRefreshCloudBalance: () => Promise<void>;
  onSignOutCloud: () => void;
  onUseCloud: () => void;
  onUseByok: () => void;
  onScanLocalAi: () => Promise<LocalScanResult>;
  onUseLocalLlm: (service: DetectedHttpService, model: string) => void;
  onConnectLocalCli: (agent: DetectedCliAgent) => Promise<boolean>;
  onTestActiveLocal: () => Promise<ConnectionTestResult>;
  getActiveEngineSummary: () => string;
  onOpenFeedback: () => void;
}

export class VersoSettingTab extends PluginSettingTab {
  private activeTab: SettingsTabSection | null = null;
  private scanning = false;
  private scanStepText = "";
  private selectedModels = new Map<string, string>();
  private lastBannerText = "";
  private lastTestLabel = "";
  private testing = false;
  private autoScanStarted = false;

  constructor(
    app: App,
    plugin: Plugin,
    private store: VersoStore,
    private mcpServer: VersoMcpServer,
    private callbacks: SettingsTabCallbacks,
  ) {
    super(app, plugin);
  }

  selectTab(tab: SettingsTabSection): void {
    this.activeTab = tab;
  }

  private resolveInitialTab(): SettingsTabSection {
    if (this.activeTab) return this.activeTab;
    const s = this.store.settings;
    if (s.activeLocalAi !== "none") return "local";
    if (s.engineMode === "builtin" || s.engineMode === "external_mcp") return "advanced";
    // Still on the default engine with no Cloud token: lead with whatever is already installed locally.
    const unconfigured = s.engineMode === "verso_cloud" && !s.cloudToken.trim();
    const scan = s.lastLocalScan;
    const foundLocal =
      !scan || scan.httpServices.some((h) => h.available) || scan.cliAgents.some((c) => c.installed);
    return unconfigured && foundLocal ? "local" : "cloud";
  }

  hide(): void {
    this.autoScanStarted = false;
  }

  display(): void {
    // First visit: look for local AI on PATH and 127.0.0.1 only, so installed agents show up without a click.
    if (!this.store.settings.lastLocalScan && !this.scanning && !this.autoScanStarted) {
      this.autoScanStarted = true;
      void this.triggerLocalScan();
      return;
    }
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("verso-settings-root");

    const currentTab = this.resolveInitialTab();
    // Pick the default tab only once the first scan has answered what is installed.
    if (!this.scanning) this.activeTab = currentTab;

    // 1. Heading + Active Engine Pill + Segmented Tabs
    new Setting(containerEl).setName(t("headingAiEngine")).setHeading();

    const headerBar = containerEl.createDiv({ cls: "verso-settings-topbar" });
    const statusPill = headerBar.createDiv({ cls: "verso-settings-active-pill" });
    statusPill.createSpan({ cls: "verso-dot verso-dot-live" });
    statusPill.createSpan({ text: this.callbacks.getActiveEngineSummary() });

    const tabs = headerBar.createDiv({ cls: "verso-seg-tabs" });
    const tabDefs: Array<{ id: SettingsTabSection; label: string }> = [
      { id: "cloud", label: t("tabCloud") },
      { id: "local", label: t("tabLocal") },
      { id: "advanced", label: t("tabAdvanced") },
    ];
    for (const tab of tabDefs) {
      const btn = tabs.createEl("button", {
        cls: `verso-seg-btn ${currentTab === tab.id ? "is-active" : ""}`,
        text: tab.label,
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => {
        this.activeTab = tab.id;
        this.display();
      });
    }

    // 2. Active Tab Body
    const panel = containerEl.createDiv({ cls: "verso-settings-panel" });
    if (currentTab === "cloud") {
      this.renderCloudTab(panel);
    } else if (currentTab === "local") {
      this.renderLocalTab(panel);
    } else {
      this.renderAdvancedTab(panel);
    }

    // 3. Writing Preferences (always accessible, clean & concise)
    new Setting(containerEl).setName(t("headingWriting")).setHeading();

    new Setting(containerEl)
      .setName(t("reviewEditsName"))
      .setDesc(t("reviewEditsDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.store.settings.defaultWriteMode === "suggestion")
          .onChange((val) => {
            this.store.updateSettings({ defaultWriteMode: val ? "suggestion" : "direct" });
          }),
      );

    new Setting(containerEl)
      .setName(t("styleGuideName"))
      .setDesc(t("styleGuideDesc"))
      .addText((text) =>
        text
          .setPlaceholder("_ai/style.md")
          .setValue(this.store.settings.styleNotePath)
          .onChange((val) => {
            this.store.updateSettings({ styleNotePath: val.trim() || "_ai/style.md" });
          }),
      );

    // 4. Community & Support (understated footer links, zero popups)
    new Setting(containerEl).setName(t("headingCommunity")).setHeading();
    new Setting(containerEl)
      .setName(t("communityName"))
      .setDesc(t("communityDesc"))
      .addButton((btn) =>
        btn
          .setButtonText(t("btnSendFeedback"))
          .setCta()
          .onClick(() => this.callbacks.onOpenFeedback()),
      )
      .addButton((btn) =>
        btn.setButtonText(t("btnJoinDiscord")).onClick(() => window.open(DISCORD_INVITE_URL, "_blank")),
      )
      .addButton((btn) =>
        btn
          .setButtonText(t("btnGithubIssues"))
          .onClick(() =>
            window.open("https://github.com/JerryChaox/verso-inline-ai/issues", "_blank"),
          ),
      );
  }

  private renderCloudTab(parent: HTMLElement): void {
    const s = this.store.settings;
    const isActivated = Boolean(s.cloudToken.trim());
    const isCloudActive = s.engineMode === "verso_cloud" && s.activeLocalAi === "none";
    const cloudBase = (s.cloudWorkerUrl || DEFAULT_VERSO_CLOUD_URL).replace(/\/+$/, "");
    const activateParams = new URLSearchParams({
      lang: getLocale(),
      src: "settings",
    });
    if (s.cachedUserId) activateParams.set("trial", s.cachedUserId);
    const activateUrl = `${cloudBase}/activate?${activateParams.toString()}`;

    if (isActivated) {
      const planLabel =
        s.cachedPlan === "trial"
          ? getLocale() === "zh"
            ? "免费试用"
            : "Free Trial"
          : s.cachedPlan === "pack_1000"
            ? getLocale() === "zh"
              ? "按次充值包"
              : "Credit Pack"
            : s.cachedPlan === "pro_monthly"
              ? "Verso Cloud Pro"
              : s.cachedUserEmail || "Verso Cloud";

      const desc =
        s.cachedRunsRemaining !== null
          ? t("cloudStatusRuns", { label: planLabel, runs: s.cachedRunsRemaining })
          : s.cachedPlan === "unlimited_pro"
            ? t("cloudStatusUnlimited", { email: s.cachedUserEmail || "Pro" })
            : s.cachedBalanceUsd !== null
              ? t("cloudStatusBalance", {
                  email: s.cachedUserEmail || "Cloud",
                  balance: s.cachedBalanceUsd.toFixed(2),
                })
              : t("cloudStatusConnected", { email: planLabel });

      new Setting(parent)
        .setName(t("cloudAccountName"))
        .setDesc(desc)
        .addButton((btn) => {
          btn.setButtonText(isCloudActive ? t("btnInUse") : t("btnSwitchUse"));
          if (isCloudActive) btn.setCta();
          btn.onClick(() => {
            this.callbacks.onUseCloud();
            this.display();
          });
        })
        .addButton((btn) =>
          btn.setButtonText(t("btnActivateBrowser")).onClick(() => {
            window.open(activateUrl, "_blank");
          }),
        )
        .addButton((btn) =>
          btn.setButtonText(t("btnRefresh")).onClick(async () => {
            await this.callbacks.onRefreshCloudBalance();
            this.display();
          }),
        )
        .addButton((btn) =>
          btn.setButtonText(t("btnSignOut")).onClick(() => {
            this.callbacks.onSignOutCloud();
            this.display();
          }),
        );
    } else {
      new Setting(parent)
        .setName(t("cloudAccountName"))
        .setDesc(t("cloudSignInDesc"))
        .addButton((btn) =>
          btn
            .setCta()
            .setButtonText(t("btnActivateBrowser"))
            .onClick(() => {
              window.open(activateUrl, "_blank");
            }),
        );
    }

    // Token import row (kept available so trial users who top up can also paste token manually)
    let tokenDraft = "";
    new Setting(parent)
      .setName(t("proTokenName"))
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("vs_...").onChange((v) => {
          tokenDraft = v.trim();
        });
      })
      .addButton((btn) =>
        btn.setButtonText(t("btnActivate")).onClick(async () => {
          if (!tokenDraft) {
            new Notice(t("proTokenMissing"));
            return;
          }
          const ok = await this.callbacks.onActivateCloud(tokenDraft);
          if (ok) this.display();
        }),
      );
  }

  private renderLocalTab(parent: HTMLElement): void {
    const scan = this.store.settings.lastLocalScan;

    // State A: Scanning
    if (this.scanning) {
      const box = parent.createDiv({ cls: "verso-local-scan-box" });
      const row = box.createDiv({ cls: "verso-local-scan-row" });
      row.createSpan({ cls: "verso-dot verso-dot-pulse" });
      row.createSpan({ text: this.scanStepText || t("scanningHttp") });
      return;
    }

    // State B: Idle (before first explicit scan click)
    if (!scan) {
      const idle = parent.createDiv({ cls: "verso-local-idle" });
      idle.createDiv({ cls: "verso-local-idle-title", text: t("localIdleTitle") });
      idle.createDiv({ cls: "verso-local-idle-desc", text: t("localIdleDesc") });
      const btnWrap = idle.createDiv({ cls: "verso-local-idle-cta" });
      const scanBtn = btnWrap.createEl("button", {
        cls: "mod-cta",
        text: t("btnDetectLocal"),
        attr: { type: "button" },
      });
      scanBtn.addEventListener("click", () => {
        void this.triggerLocalScan();
      });
      return;
    }

    // State C: Scan Results
    const httpCount = scan.httpServices.filter((h) => h.available).length;
    const cliCount = scan.cliAgents.filter((c) => c.installed).length;

    const topRow = parent.createDiv({ cls: "verso-local-summary-row" });
    topRow.createSpan({
      cls: "verso-local-summary-text",
      text: t("scanSummary", { http: httpCount, cli: cliCount }),
    });
    const rescanBtn = topRow.createEl("button", {
      cls: "verso-btn-xs",
      text: t("btnRescan"),
      attr: { type: "button" },
    });
    rescanBtn.addEventListener("click", () => {
      void this.triggerLocalScan();
    });

    // Group 1: Local HTTP LLM Services
    parent.createDiv({ cls: "verso-local-group-label", text: t("localGroupHttp") });
    const httpList = parent.createDiv({ cls: "verso-local-list" });
    for (const svc of scan.httpServices) {
      this.renderHttpRow(httpList, svc);
    }

    // Group 2: Local CLI Agents
    parent.createDiv({ cls: "verso-local-group-label", text: t("localGroupCli") });
    const cliList = parent.createDiv({ cls: "verso-local-list" });
    for (const agent of scan.cliAgents) {
      this.renderCliRow(cliList, agent);
    }

    // Active Local Feedback Banner + Test Connection button
    const activeLocal = this.store.settings.activeLocalAi;
    if (activeLocal !== "none") {
      const banner = parent.createDiv({ cls: "verso-local-banner" });
      const bannerMsg =
        this.lastBannerText ||
        (activeLocal === "ollama" || activeLocal === "lmstudio"
          ? t("bannerLocalLlmActive", {
              name: this.store.settings.activeLocalAiLabel || activeLocal,
              model: this.store.settings.model,
            })
          : t("bannerLocalCliActive", {
              port: this.store.settings.mcpPort,
              name: this.store.settings.activeLocalAiLabel || activeLocal,
            }));
      banner.createSpan({ cls: "verso-local-banner-text", text: bannerMsg });

      const testBtn = banner.createEl("button", {
        cls: "verso-btn-xs",
        text: this.testing ? t("btnTesting") : this.lastTestLabel || t("btnTestConn"),
        attr: { type: "button" },
      });
      testBtn.disabled = this.testing;
      testBtn.addEventListener("click", () => {
        void this.triggerConnectionTest();
      });

      const route = describeExecutionRoute(this.store.settings, getLocale());
      const routeMeta = parent.createDiv({ cls: "verso-local-route-meta" });
      routeMeta.createSpan({
        cls: "verso-route-chip",
        text: `${t("routeBridgePrefix")}: ${route.bridgeLabel}`,
      });
      routeMeta.createSpan({
        cls: `verso-route-chip ${route.isOnDeviceOnly ? "is-on-device" : "is-hosted"}`,
        text: `${t("routeModelPrefix")}: ${route.modelLabel}`,
      });
    }
  }

  private renderHttpRow(container: HTMLElement, svc: DetectedHttpService): void {
    const isActive = this.store.settings.activeLocalAi === svc.id;
    const row = container.createDiv({
      cls: `verso-local-row ${svc.available ? "" : "is-muted"}`,
    });

    const left = row.createDiv({ cls: "verso-local-row-left" });
    left.createSpan({ cls: `verso-dot ${svc.available ? "verso-dot-live" : "verso-dot-off"}` });
    left.createSpan({ cls: "verso-local-name", text: svc.name });
    left.createSpan({
      cls: "verso-local-meta",
      text: svc.baseUrl.replace(/^https?:\/\//, ""),
    });

    const right = row.createDiv({ cls: "verso-local-row-right" });
    if (!svc.available) {
      right.createSpan({ cls: "verso-local-status", text: t("statusNotRunning") });
      return;
    }

    if (svc.models.length === 0) {
      right.createSpan({ cls: "verso-local-status", text: t("statusNoModels") });
      return;
    }

    const currentSelected =
      this.selectedModels.get(svc.id) ||
      (isActive && svc.models.includes(this.store.settings.model)
        ? this.store.settings.model
        : svc.models[0]);
    this.selectedModels.set(svc.id, currentSelected);

    const select = right.createEl("select", { cls: "verso-local-select dropdown" });
    for (const model of svc.models) {
      const opt = select.createEl("option", { value: model, text: model });
      if (model === currentSelected) opt.selected = true;
    }
    select.addEventListener("change", () => {
      const chosen = select.value;
      this.selectedModels.set(svc.id, chosen);
      if (this.store.settings.activeLocalAi === svc.id) {
        this.callbacks.onUseLocalLlm(svc, chosen);
        this.lastBannerText = t("bannerLocalLlmActive", { name: svc.name, model: chosen });
        this.lastTestLabel = "";
        this.display();
      }
    });

    const useBtn = right.createEl("button", {
      cls: isActive ? "verso-btn-xs mod-cta" : "verso-btn-xs",
      text: isActive ? t("btnInUse") : t("btnUse"),
      attr: { type: "button" },
    });
    useBtn.addEventListener("click", () => {
      const chosen = this.selectedModels.get(svc.id) || svc.models[0];
      this.callbacks.onUseLocalLlm(svc, chosen);
      this.lastBannerText = t("bannerLocalLlmActive", { name: svc.name, model: chosen });
      this.lastTestLabel = "";
      this.display();
    });
  }

  private renderCliRow(container: HTMLElement, agent: DetectedCliAgent): void {
    const isActive = this.store.settings.activeLocalAi === agent.id;
    const row = container.createDiv({
      cls: `verso-local-row ${agent.installed ? "" : "is-muted"}`,
    });

    const left = row.createDiv({ cls: "verso-local-row-left" });
    left.createSpan({ cls: `verso-dot ${agent.installed ? "verso-dot-live" : "verso-dot-off"}` });
    left.createSpan({ cls: "verso-local-name", text: agent.name });
    left.createSpan({
      cls: "verso-local-meta",
      text: agent.installed ? [agent.version, agent.path].filter(Boolean).join(" · ") : agent.bin,
    });

    const right = row.createDiv({ cls: "verso-local-row-right" });
    if (!agent.installed) {
      right.createSpan({ cls: "verso-local-status", text: t("statusNotInstalled") });
      return;
    }

    const btn = right.createEl("button", {
      cls: isActive ? "verso-btn-xs mod-cta" : "verso-btn-xs",
      text: isActive ? t("btnConnected") : t("btnConnect"),
      attr: { type: "button" },
    });
    btn.addEventListener("click", () => {
      btn.disabled = true;
      void this.callbacks.onConnectLocalCli(agent).then(() => {
        this.lastBannerText = t("bannerLocalCliActive", {
          port: this.store.settings.mcpPort,
          name: agent.name,
        });
        this.lastTestLabel = "";
        this.display();
      });
    });
  }

  private renderAdvancedTab(parent: HTMLElement): void {
    const s = this.store.settings;
    const isByokActive = s.engineMode === "builtin" && s.activeLocalAi === "none";

    new Setting(parent)
      .setName(t("byokName"))
      .setDesc(t("byokDesc"))
      .addButton((btn) => {
        btn.setButtonText(isByokActive ? t("btnInUse") : t("btnSwitchUse"));
        if (isByokActive) btn.setCta();
        btn.onClick(() => {
          this.callbacks.onUseByok();
          this.display();
        });
      });

    new Setting(parent)
      .setName(t("modelName"))
      .addDropdown((dd) =>
        dd
          .addOption("openai", "OpenAI / DeepSeek")
          .addOption("gemini", "Gemini")
          .addOption("anthropic", "Claude")
          .setValue(s.builtinProvider)
          .onChange((val) => {
            this.store.updateSettings({ builtinProvider: val as BuiltinProvider });
          }),
      )
      .addText((text) =>
        text.setValue(s.model).onChange((val) => {
          this.store.updateSettings({ model: val.trim() });
        }),
      );

    new Setting(parent)
      .setName(t("apiKeyName"))
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder(t("apiKeyPlaceholder"))
          .setValue(s.apiKey)
          .onChange((val) => this.store.updateSettings({ apiKey: val.trim() }));
      });

    new Setting(parent)
      .setName(t("baseUrlName"))
      .addText((text) =>
        text
          .setPlaceholder("https://api.deepseek.com/v1")
          .setValue(s.apiBaseUrl)
          .onChange((val) => this.store.updateSettings({ apiBaseUrl: val.trim() })),
      );

    new Setting(parent)
      .setName(t("mcpServerName"))
      .setDesc(
        this.mcpServer.isRunning()
          ? t("mcpRunningAt", { url: this.mcpServer.getEndpointUrl() })
          : t("mcpStopped"),
      )
      .addToggle((toggle) =>
        toggle.setValue(s.mcpEnabled).onChange(async (val) => {
          this.store.updateSettings({ mcpEnabled: val });
          await this.mcpServer.restart();
          this.display();
        }),
      );

    new Setting(parent)
      .setName(t("wakeupModeName"))
      .addDropdown((dd) =>
        dd
          .addOption("cli", t("wakeupCli"))
          .addOption("wait_for_tasks", t("wakeupWaitForTasks"))
          .addOption("webhook", t("wakeupWebhook"))
          .setValue(s.wakeupMode)
          .onChange((val) => {
            this.store.updateSettings({ wakeupMode: val as WakeupMode });
            this.display();
          }),
      );

    if (s.wakeupMode === "cli") {
      new Setting(parent)
        .setName(t("cliTemplateName"))
        .addText((text) =>
          text.setValue(s.cliCommandTemplate).onChange((val) => {
            this.store.updateSettings({ cliCommandTemplate: val });
          }),
        );
    }

    if (s.wakeupMode === "webhook") {
      new Setting(parent)
        .setName(t("webhookUrlName"))
        .addText((text) =>
          text.setValue(s.webhookUrl).onChange((val) => {
            this.store.updateSettings({ webhookUrl: val.trim() });
          }),
        );
    }

    new Setting(parent)
      .setName(t("customCloudUrlName"))
      .addText((text) =>
        text.setValue(s.cloudWorkerUrl).onChange((val) => {
          this.store.updateSettings({
            cloudWorkerUrl: val.trim().replace(/\/+$/, "") || DEFAULT_VERSO_CLOUD_URL,
          });
        }),
      );
  }

  private async triggerLocalScan(): Promise<void> {
    this.scanning = true;
    this.scanStepText = t("scanningHttp");
    this.lastTestLabel = "";
    this.display();

    const stepTimer = window.setTimeout(() => {
      if (this.scanning) {
        this.scanStepText = t("scanningCli");
        this.display();
      }
    }, 320);

    try {
      await this.callbacks.onScanLocalAi();
    } finally {
      window.clearTimeout(stepTimer);
      this.scanning = false;
      this.display();
    }
  }

  private async triggerConnectionTest(): Promise<void> {
    this.testing = true;
    this.display();
    try {
      const res = await this.callbacks.onTestActiveLocal();
      if (res.ok) {
        this.lastTestLabel =
          typeof res.modelCount === "number"
            ? t("testOkLlm", { ms: res.latencyMs, count: res.modelCount })
            : t("testOkCli", { ms: res.latencyMs, version: res.detail });
      } else {
        this.lastTestLabel = t("testFail", { reason: res.detail });
      }
    } finally {
      this.testing = false;
      this.display();
    }
  }
}

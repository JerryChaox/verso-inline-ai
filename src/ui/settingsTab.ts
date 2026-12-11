import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { DISCORD_INVITE_URL } from "../core/feedback";
import { cliAgentForTemplate, ConnectionTestResult } from "../engine/localDetector";
import { cloudBaseUrl, cloudMcpUrl, VersoMcpServer } from "../engine/mcpServer";
import { getLocale, t } from "../i18n";
import { alignActiveCliWithTemplate, VersoStore } from "../state/store";
import {
  BuiltinProvider,
  DEFAULT_VERSO_CLOUD_URL,
  DetectedCliAgent,
  DetectedHttpService,
  LocalScanResult,
  WakeupMode,
} from "../types";

export type SettingsTabSection = "local" | "cloud";

export interface SettingsTabCallbacks {
  onActivateCloud: (token: string, cloudUrl?: string) => Promise<boolean>;
  onRefreshCloudBalance: () => Promise<void>;
  onSignOutCloud: () => void;
  onUseCloud: () => void;
  onStartCloudTrial: () => Promise<boolean>;
  onUseByok: () => void;
  onScanLocalAi: () => Promise<LocalScanResult>;
  onUseLocalLlm: (service: DetectedHttpService, model: string) => void;
  onConnectLocalCli: (agent: DetectedCliAgent) => Promise<boolean>;
  onTestActiveLocal: () => Promise<ConnectionTestResult>;
  getActiveEngineSummary: () => string;
  onOpenFeedback: () => void;
}

/** Local CLIs that can mount the Verso Cloud research MCP per run. */
const CLOUD_MCP_CLIS = new Set(["claude", "codex"]);

/** Obsidian's own settings-group markup: 1.11+ draws it as one divided card, older versions as flat rows. */
function settingGroup(parent: HTMLElement, heading?: string): HTMLElement {
  const group = parent.createDiv({ cls: "setting-group" });
  if (heading) new Setting(group).setName(heading).setHeading();
  return group.createDiv({ cls: "setting-items" });
}

function disclosure(parent: HTMLElement, cls: string, summary: string, open: boolean, onToggle: (open: boolean) => void): HTMLElement {
  const details = parent.createEl("details", { cls });
  details.open = open;
  details.addEventListener("toggle", () => onToggle(details.open));
  details.createEl("summary", { text: summary });
  return details;
}

export class VersoSettingTab extends PluginSettingTab {
  private activeTab: SettingsTabSection | null = null;
  private scanning = false;
  private scanStepText = "";
  private selectedModels = new Map<string, string>();
  private lastTestLabel = "";
  private testing = false;
  private autoScanStarted = false;
  /** Disclosure states survive the frequent re-renders; null = follow the default for the current mode. */
  private advancedOpen: boolean | null = null;
  private undetectedOpen = false;
  private replaceTokenOpen = false;
  private startingTrial = false;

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
    if (s.engineMode !== "verso_cloud" || s.activeLocalAi !== "none") return "local";
    // Still on the default engine with no Cloud token: lead with whatever is already installed locally.
    const scan = s.lastLocalScan;
    const foundLocal =
      !scan || scan.httpServices.some((h) => h.available) || scan.cliAgents.some((c) => c.installed);
    return !s.cloudToken.trim() && foundLocal ? "local" : "cloud";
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

    this.renderTopBar(containerEl, currentTab);
    if (currentTab === "local") {
      this.renderLocalView(containerEl);
    } else {
      this.renderCloudView(containerEl);
    }

    const writing = settingGroup(containerEl, t("headingWriting"));
    new Setting(writing)
      .setName(t("reviewEditsName"))
      .setDesc(t("reviewEditsDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.store.settings.defaultWriteMode === "suggestion")
          .onChange((val) => {
            this.store.updateSettings({ defaultWriteMode: val ? "suggestion" : "direct" });
          }),
      );
    new Setting(writing)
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

    this.renderAdvanced(containerEl);

    new Setting(settingGroup(containerEl))
      .setName(t("communityName"))
      .setDesc(t("communityDesc"))
      .addButton((btn) => btn.setButtonText(t("btnSendFeedback")).onClick(() => this.callbacks.onOpenFeedback()))
      .addButton((btn) =>
        btn.setButtonText(t("btnJoinDiscord")).onClick(() => window.open(DISCORD_INVITE_URL, "_blank")),
      )
      .addButton((btn) =>
        btn
          .setButtonText(t("btnGithubIssues"))
          .onClick(() => window.open("https://github.com/JerryChaox/verso-inline-ai/issues", "_blank")),
      );
  }

  private renderTopBar(parent: HTMLElement, currentTab: SettingsTabSection): void {
    const bar = parent.createDiv({ cls: "verso-settings-topbar" });
    const status = bar.createDiv({ cls: "verso-settings-status" });
    status.createSpan({ cls: "verso-dot verso-dot-live" });
    status.createSpan({ text: this.callbacks.getActiveEngineSummary() });

    const tabs = bar.createDiv({ cls: "verso-seg-tabs", attr: { role: "tablist" } });
    const tabDefs: Array<{ id: SettingsTabSection; label: string }> = [
      { id: "local", label: t("tabLocal") },
      { id: "cloud", label: t("tabCloud") },
    ];
    for (const tab of tabDefs) {
      const selected = currentTab === tab.id;
      const btn = tabs.createEl("button", {
        cls: `verso-seg-btn${selected ? " is-active" : ""}`,
        text: tab.label,
        attr: { type: "button", role: "tab", "aria-selected": String(selected) },
      });
      btn.addEventListener("click", () => {
        this.activeTab = tab.id;
        this.display();
      });
    }
  }

  private renderLocalView(parent: HTMLElement): void {
    const s = this.store.settings;
    const scan = s.lastLocalScan;

    if (this.scanning) {
      const row = parent.createDiv({ cls: "verso-local-scanning" });
      row.createSpan({ cls: "verso-dot verso-dot-pulse" });
      row.createSpan({ text: this.scanStepText || t("scanningHttp") });
      return;
    }

    if (!scan) {
      new Setting(settingGroup(parent))
        .setName(t("localIdleTitle"))
        .setDesc(t("localIdleDesc"))
        .addButton((btn) =>
          btn
            .setCta()
            .setButtonText(t("btnDetectLocal"))
            .onClick(() => void this.triggerLocalScan()),
        );
      return;
    }

    const liveHttp = scan.httpServices.filter((h) => h.available);
    const installedCli = scan.cliAgents.filter((c) => c.installed);
    const found = liveHttp.length + installedCli.length;

    const list = settingGroup(parent);
    const toolbar = new Setting(list)
      .setClass("verso-local-toolbar")
      .setName(found ? t("localFoundCount", { count: found }) : t("localNoneFound"));
    if (this.lastTestLabel) toolbar.setDesc(this.lastTestLabel);
    if (s.activeLocalAi !== "none") {
      toolbar.addButton((btn) => {
        btn.setButtonText(this.testing ? t("btnTesting") : t("btnTestConn")).onClick(() => {
          void this.triggerConnectionTest();
        });
        btn.setDisabled(this.testing);
      });
    }
    toolbar.addButton((btn) => btn.setButtonText(t("btnRescan")).onClick(() => void this.triggerLocalScan()));

    for (const svc of liveHttp) this.renderHttpRow(list, svc);
    for (const agent of installedCli) this.renderCliRow(list, agent);

    if (CLOUD_MCP_CLIS.has(s.activeLocalAi)) this.renderCloudMcpToggle(settingGroup(parent));

    const missing = [
      ...scan.httpServices.filter((h) => !h.available).map((h) => ({ name: h.name, status: t("statusNotRunning") })),
      ...scan.cliAgents.filter((c) => !c.installed).map((c) => ({ name: c.name, status: t("statusNotInstalled") })),
    ];
    if (missing.length) {
      const details = disclosure(
        parent,
        "verso-disclosure",
        t("localUndetected", { count: missing.length }),
        this.undetectedOpen,
        (open) => (this.undetectedOpen = open),
      );
      const rows = settingGroup(details);
      for (const item of missing) {
        new Setting(rows).setName(item.name).setDesc(item.status).setClass("verso-row-muted");
      }
    }
  }

  private renderHttpRow(parent: HTMLElement, svc: DetectedHttpService): void {
    const isActive = this.store.settings.activeLocalAi === svc.id;
    const row = new Setting(parent).setName(svc.name).setDesc(svc.baseUrl.replace(/^https?:\/\//, ""));
    if (svc.models.length === 0) {
      row.setDesc(`${svc.baseUrl.replace(/^https?:\/\//, "")} · ${t("statusNoModels")}`);
      return;
    }

    const selected =
      this.selectedModels.get(svc.id) ||
      (isActive && svc.models.includes(this.store.settings.model) ? this.store.settings.model : svc.models[0]);
    this.selectedModels.set(svc.id, selected);

    row.addDropdown((dd) => {
      for (const model of svc.models) dd.addOption(model, model);
      dd.setValue(selected).onChange((chosen) => {
        this.selectedModels.set(svc.id, chosen);
        if (this.store.settings.activeLocalAi === svc.id) {
          this.callbacks.onUseLocalLlm(svc, chosen);
          this.lastTestLabel = "";
          this.display();
        }
      });
    });
    row.addButton((btn) => {
      btn.setButtonText(isActive ? t("btnInUse") : t("btnUse")).onClick(() => {
        this.callbacks.onUseLocalLlm(svc, this.selectedModels.get(svc.id) || svc.models[0]);
        this.lastTestLabel = "";
        this.display();
      });
      if (isActive) btn.setCta();
    });
  }

  private renderCliRow(parent: HTMLElement, agent: DetectedCliAgent): void {
    const isActive = this.store.settings.activeLocalAi === agent.id;
    new Setting(parent)
      .setName(agent.name)
      .setDesc([agent.version, agent.path].filter(Boolean).join(" · "))
      .addButton((btn) => {
        btn.setButtonText(isActive ? t("btnConnected") : t("btnConnect")).onClick(() => {
          btn.setDisabled(true);
          void this.callbacks.onConnectLocalCli(agent).then(() => {
            this.lastTestLabel = "";
            this.display();
          });
        });
        if (isActive) btn.setCta();
      });
  }

  private renderCloudMcpToggle(parent: HTMLElement): void {
    const s = this.store.settings;
    const missingToken = s.attachCloudResearchMcp && !s.cloudToken.trim();
    const row = new Setting(parent)
      .setName(t("attachCloudMcpName"))
      .setDesc(missingToken ? t("attachCloudMcpNeedsToken") : t("attachCloudMcpDesc"))
      .addToggle((toggle) =>
        toggle.setValue(s.attachCloudResearchMcp).onChange((val) => {
          this.store.updateSettings({ attachCloudResearchMcp: val });
          this.display();
        }),
      );
    if (missingToken) {
      row.descEl.addClass("mod-warning");
      row.addButton((btn) =>
        btn
          .setCta()
          .setButtonText(t("btnGoActivateCloud"))
          .onClick(() => {
            this.activeTab = "cloud";
            this.display();
          }),
      );
    }
  }

  private renderCloudView(parent: HTMLElement): void {
    const s = this.store.settings;
    const isActivated = Boolean(s.cloudToken.trim());
    const isCloudActive = s.engineMode === "verso_cloud" && s.activeLocalAi === "none";
    const cloudBase = cloudBaseUrl(s);
    const activateParams = new URLSearchParams({ lang: getLocale(), src: "settings" });
    if (s.cachedUserId) activateParams.set("trial", s.cachedUserId);
    const activateUrl = `${cloudBase}/activate?${activateParams.toString()}`;

    const group = settingGroup(parent);
    const account = new Setting(group).setName(t("cloudAccountName"));
    const desc = createFragment((frag) => {
      frag.appendText(
        isActivated
          ? this.describeCloudAccount()
          : s.trialClaimed
            ? t("cloudTrialSignedOutDesc")
            : t("cloudSignInDesc"),
      );
      if (isActivated) {
        frag.appendText(" · ");
        frag.createEl("a", { cls: "verso-nowrap", text: t("btnActivateBrowser"), href: activateUrl });
      }
    });
    account.setDesc(desc);
    if (isActivated) {
      account
        .addButton((btn) =>
          btn
            .setCta()
            .setButtonText(isCloudActive ? t("btnInUse") : t("btnUseCloud"))
            .onClick(() => {
              this.callbacks.onUseCloud();
              this.display();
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
      account.addButton((btn) => {
        btn.setButtonText(t("btnPlans")).onClick(() => window.open(activateUrl, "_blank"));
        if (s.trialClaimed) btn.setCta();
      });
      if (!s.trialClaimed) {
        account.addButton((btn) =>
          btn
            .setCta()
            .setButtonText(t("btnStartTrial"))
            .setDisabled(this.startingTrial)
            .onClick(async () => {
              this.startingTrial = true;
              btn.setDisabled(true);
              try {
                await this.callbacks.onStartCloudTrial();
              } finally {
                this.startingTrial = false;
                this.display();
              }
            }),
        );
      }
    }

    if (!isActivated) {
      this.renderTokenInput(group);
      return;
    }

    const mcpUrl = cloudMcpUrl(s) ?? `${cloudBase}/mcp`;
    const claudeCmd = `claude mcp add --scope user --transport http verso-research ${mcpUrl} --header "Authorization: Bearer ${s.cloudToken.trim()}"`;
    new Setting(group)
      .setName(t("externalMcpName"))
      .setDesc(t("externalMcpDesc"))
      .addButton((btn) =>
        btn.setButtonText(t("btnCopyClaudeCmd")).onClick(() => void this.copy(claudeCmd, t("btnCopyClaudeCmd"))),
      )
      .addButton((btn) => btn.setButtonText(t("btnCopyMcpUrl")).onClick(() => void this.copy(mcpUrl, mcpUrl)));

    const details = disclosure(
      parent,
      "verso-disclosure",
      t("cloudReplaceToken"),
      this.replaceTokenOpen,
      (open) => (this.replaceTokenOpen = open),
    );
    this.renderTokenInput(settingGroup(details));
  }

  private renderTokenInput(parent: HTMLElement): void {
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
          if (await this.callbacks.onActivateCloud(tokenDraft)) {
            this.replaceTokenOpen = false;
            this.display();
          }
        }),
      );
  }

  private describeCloudAccount(): string {
    const s = this.store.settings;
    const zh = getLocale() === "zh";
    const planLabel =
      s.cachedPlan === "trial"
        ? zh
          ? "免费试用"
          : "Free Trial"
        : s.cachedPlan === "pack_1000"
          ? zh
            ? "按次充值包"
            : "Credit Pack"
          : s.cachedPlan === "pro_monthly"
            ? "Verso Cloud Pro"
            : s.cachedUserEmail || "Verso Cloud";
    if (s.cachedRunsRemaining !== null) return t("cloudStatusRuns", { label: planLabel, runs: s.cachedRunsRemaining });
    if (s.cachedPlan === "unlimited_pro") return t("cloudStatusUnlimited", { email: s.cachedUserEmail || "Pro" });
    if (s.cachedBalanceUsd !== null) {
      return t("cloudStatusBalance", { email: s.cachedUserEmail || "Cloud", balance: s.cachedBalanceUsd.toFixed(2) });
    }
    return t("cloudStatusConnected", { email: planLabel });
  }

  private async copy(text: string, what: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      new Notice(t("noticeCopied", { what }));
    } catch {
      new Notice(t("noticeCopyFailed"));
    }
  }

  private renderAdvanced(parent: HTMLElement): void {
    const s = this.store.settings;
    const isByokActive = s.engineMode === "builtin" && s.activeLocalAi === "none";
    const isManualBridge = s.engineMode === "external_mcp" && s.wakeupMode !== "cli";

    const details = disclosure(
      parent,
      "verso-advanced-disclosure",
      t("advancedSummary"),
      this.advancedOpen ?? (isByokActive || isManualBridge),
      (open) => (this.advancedOpen = open),
    );
    const byok = settingGroup(details);
    const bridge = settingGroup(details);

    new Setting(byok)
      .setName(t("byokName"))
      .setDesc(t("byokDesc"))
      .addButton((btn) => {
        btn.setButtonText(isByokActive ? t("btnInUse") : t("btnSwitchUse")).onClick(() => {
          this.callbacks.onUseByok();
          this.display();
        });
        if (isByokActive) btn.setCta();
      });

    new Setting(byok)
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

    new Setting(byok).setName(t("apiKeyName")).addText((text) => {
      text.inputEl.type = "password";
      text
        .setPlaceholder(t("apiKeyPlaceholder"))
        .setValue(s.apiKey)
        .onChange((val) => this.store.updateSettings({ apiKey: val.trim() }));
    });

    new Setting(byok).setName(t("baseUrlName")).addText((text) =>
      text
        .setPlaceholder("https://api.deepseek.com/v1")
        .setValue(s.apiBaseUrl)
        .onChange((val) => this.store.updateSettings({ apiBaseUrl: val.trim() })),
    );

    new Setting(bridge)
      .setName(t("mcpServerName"))
      .setDesc(
        this.mcpServer.isRunning() ? t("mcpRunningAt", { url: this.mcpServer.getEndpointUrl() }) : t("mcpStopped"),
      )
      .addToggle((toggle) =>
        toggle.setValue(s.mcpEnabled).onChange(async (val) => {
          this.store.updateSettings({ mcpEnabled: val });
          await this.mcpServer.restart();
          this.display();
        }),
      );

    new Setting(bridge).setName(t("wakeupModeName")).addDropdown((dd) =>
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
      new Setting(bridge).setName(t("cliTemplateName")).addText((text) => {
        text.setValue(s.cliCommandTemplate).onChange((val) => {
          const next = { ...this.store.settings, cliCommandTemplate: val };
          this.store.updateSettings({ cliCommandTemplate: val, ...alignActiveCliWithTemplate(next) });
        });
        // Redraw only when editing switched the CLI (e.g. Claude → Codex): a redraw on every blur would
        // swallow the click that moved focus to another control.
        const cliAtFocus = () => cliAgentForTemplate(this.store.settings.cliCommandTemplate)?.id;
        let before = cliAtFocus();
        text.inputEl.addEventListener("focus", () => (before = cliAtFocus()));
        text.inputEl.addEventListener("blur", () => {
          if (cliAtFocus() !== before) this.display();
        });
      });
    }

    if (s.wakeupMode === "webhook") {
      new Setting(bridge).setName(t("webhookUrlName")).addText((text) =>
        text.setValue(s.webhookUrl).onChange((val) => {
          this.store.updateSettings({ webhookUrl: val.trim() });
        }),
      );
    }

    new Setting(bridge).setName(t("customCloudUrlName")).addText((text) =>
      text.setValue(s.cloudWorkerUrl).onChange((val) => {
        this.store.updateSettings({ cloudWorkerUrl: val.trim().replace(/\/+$/, "") || DEFAULT_VERSO_CLOUD_URL });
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

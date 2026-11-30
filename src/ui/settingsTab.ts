import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { VersoMcpServer } from "../engine/mcpServer";
import { VersoStore } from "../state/store";
import {
  BuiltinProvider,
  DEFAULT_VERSO_CLOUD_URL,
  EngineMode,
  WakeupMode,
} from "../types";

export interface SettingsTabCallbacks {
  onActivateCloud: (token: string, cloudUrl?: string) => Promise<boolean>;
  onRefreshCloudBalance: () => Promise<void>;
  onSignOutCloud: () => void;
  onSyncPiMcp: () => Promise<void>;
}

export class VersoSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private store: VersoStore,
    private mcpServer: VersoMcpServer,
    private callbacks: SettingsTabCallbacks,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Verso Inline AI").setHeading();

    // --- 1. Verso Pro Account (Clean Default) ---
    const isActivated = Boolean(this.store.settings.cloudToken.trim());
    const cloudBase = (this.store.settings.cloudWorkerUrl || DEFAULT_VERSO_CLOUD_URL).replace(
      /\/+$/,
      "",
    );

    if (isActivated) {
      const bal =
        this.store.settings.cachedPlan === "unlimited_pro"
          ? "限时云端无限量对话（$20/月）"
          : this.store.settings.cachedBalanceUsd !== null
            ? `$${this.store.settings.cachedBalanceUsd.toFixed(2)} remaining`
            : "Connected";
      new Setting(containerEl)
        .setName("Verso Pro")
        .setDesc(
          `✓ ${this.store.settings.cachedUserEmail || "Active"} · ${bal}`,
        )
        .addButton((btn) =>
          btn.setButtonText("Refresh").onClick(async () => {
            await this.callbacks.onRefreshCloudBalance();
            this.display();
          }),
        )
        .addButton((btn) =>
          btn.setButtonText("Sign Out").onClick(() => {
            this.callbacks.onSignOutCloud();
            this.display();
          }),
        );
    } else {
      let tokenDraft = "";
      new Setting(containerEl)
        .setName("Verso Pro")
        .setDesc("Sign in via browser or paste your Pro token to start using @ inline immediately.")
        .addButton((btn) =>
          btn
            .setCta()
            .setButtonText("Activate in Browser ↗")
            .onClick(() => {
              window.open(`${cloudBase}/activate`, "_blank");
            }),
        );

      new Setting(containerEl)
        .setName("Pro Token")
        .addText((text) => {
          text.inputEl.type = "password";
          text.setPlaceholder("vs_...").onChange((v) => {
            tokenDraft = v.trim();
          });
        })
        .addButton((btn) =>
          btn.setButtonText("Activate").onClick(async () => {
            if (!tokenDraft) {
              new Notice("Paste your vs_... token first.");
              return;
            }
            const ok = await this.callbacks.onActivateCloud(tokenDraft);
            if (ok) this.display();
          }),
        );
    }

    // --- 2. Simple Writing Preferences ---
    new Setting(containerEl)
      .setName("Model")
      .setDesc("Choose which model handles your @ requests.")
      .addDropdown((dd) =>
        dd
          .addOption("openai", "DeepSeek")
          .addOption("gemini", "Gemini")
          .addOption("anthropic", "Claude")
          .setValue(this.store.settings.builtinProvider)
          .onChange((val) => {
            const provider = val as BuiltinProvider;
            const defaultModel =
              provider === "gemini"
                ? "gemini-2.5-pro"
                : provider === "anthropic"
                  ? "claude-sonnet-4-20250514"
                  : "deepseek-chat";
            this.store.updateSettings({ builtinProvider: provider, model: defaultModel });
            this.display();
          }),
      )
      .addText((text) =>
        text
          .setValue(this.store.settings.model)
          .onChange((val) => this.store.updateSettings({ model: val.trim() })),
      );

    new Setting(containerEl)
      .setName("Review edits before applying")
      .setDesc("When on, edits show an inline Accept / Reject diff card; when off, edits apply directly (Cmd+Z undoable).")
      .addToggle((toggle) =>
        toggle
          .setValue(this.store.settings.defaultWriteMode === "suggestion")
          .onChange((val) => {
            this.store.updateSettings({ defaultWriteMode: val ? "suggestion" : "direct" });
          }),
      );

    new Setting(containerEl)
      .setName("Style guide note")
      .setDesc("Vault note where Verso learns your tone and formatting preferences.")
      .addText((text) =>
        text
          .setPlaceholder("_ai/style.md")
          .setValue(this.store.settings.styleNotePath)
          .onChange((val) => {
            this.store.updateSettings({ styleNotePath: val.trim() || "_ai/style.md" });
          }),
      );

    // --- 3. Collapsed Advanced / Developer Options ---
    const details = containerEl.createEl("details", { cls: "verso-advanced-details" });
    details.createEl("summary", { text: "Advanced (BYOK, Local Pi Agent & MCP)" });

    new Setting(details)
      .setName("Backend mode")
      .addDropdown((dd) =>
        dd
          .addOption("verso_cloud", "Verso Cloud (Default)")
          .addOption("builtin", "Own API Key (BYOK)")
          .addOption("external_mcp", "External MCP / Pi Agent")
          .setValue(this.store.settings.engineMode)
          .onChange((val) => {
            this.store.updateSettings({ engineMode: val as EngineMode });
            this.display();
          }),
      );

    if (this.store.settings.engineMode === "builtin") {
      new Setting(details)
        .setName("Own API Key")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("Paste API key…")
            .setValue(this.store.settings.apiKey)
            .onChange((val) => this.store.updateSettings({ apiKey: val.trim() }));
        });

      new Setting(details)
        .setName("Custom Base URL (optional)")
        .addText((text) =>
          text
            .setValue(this.store.settings.apiBaseUrl)
            .onChange((val) => this.store.updateSettings({ apiBaseUrl: val.trim() })),
        );
    }

    new Setting(details)
      .setName("Use local Pi Agent")
      .setDesc("Delegate @ requests to your local Pi Agent with persistent per-note sessions.")
      .addToggle((toggle) =>
        toggle.setValue(this.store.settings.preferPiAgentOnCloud).onChange(async (val) => {
          this.store.updateSettings({ preferPiAgentOnCloud: val });
          if (val) await this.callbacks.onSyncPiMcp();
          this.display();
        }),
      );

    new Setting(details)
      .setName("Local MCP server")
      .setDesc(
        this.mcpServer.isRunning()
          ? `Listening at ${this.mcpServer.getEndpointUrl()}`
          : "Stopped",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.store.settings.mcpEnabled).onChange(async (val) => {
          this.store.updateSettings({ mcpEnabled: val });
          await this.mcpServer.restart();
          this.display();
        }),
      );

    new Setting(details)
      .setName("External wakeup")
      .addDropdown((dd) =>
        dd
          .addOption("wait_for_tasks", "MCP Long-Poll")
          .addOption("cli", "CLI Command (Pi / Claude Code)")
          .addOption("webhook", "Webhook")
          .setValue(this.store.settings.wakeupMode)
          .onChange((val) => {
            this.store.updateSettings({ wakeupMode: val as WakeupMode });
            this.display();
          }),
      );

    new Setting(details)
      .setName("Custom Cloud URL")
      .addText((text) =>
        text
          .setValue(this.store.settings.cloudWorkerUrl)
          .onChange((val) =>
            this.store.updateSettings({
              cloudWorkerUrl: val.trim().replace(/\/+$/, "") || DEFAULT_VERSO_CLOUD_URL,
            }),
          ),
      );
  }
}

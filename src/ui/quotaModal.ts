import { App, Modal } from "obsidian";
import { t } from "../i18n";

export interface QuotaModalOptions {
  plan: string;
  activateUrl: string;
  onChooseTopUp: () => void;
  onChooseLocalAi: () => void;
}

export class VersoQuotaModal extends Modal {
  constructor(
    app: App,
    private options: QuotaModalOptions,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("verso-quota-modal");

    const isTrial = this.options.plan === "trial" || !this.options.plan;

    contentEl.createEl("h3", {
      cls: "verso-quota-title",
      text: isTrial ? t("quotaTrialTitle") : t("quotaPaidTitle"),
    });
    contentEl.createEl("p", {
      cls: "verso-quota-desc",
      text: isTrial ? t("quotaTrialDesc") : t("quotaPaidDesc"),
    });

    const cards = contentEl.createDiv({ cls: "verso-quota-grid" });

    // Option 1: Continue with zero-config Verso Cloud ($5 pack or $12/mo Pro)
    const cloudCard = cards.createDiv({ cls: "verso-quota-card is-primary" });
    cloudCard.createDiv({ cls: "verso-quota-card-title", text: t("quotaCloudCardTitle") });
    cloudCard.createDiv({ cls: "verso-quota-card-meta", text: t("quotaCloudCardMeta") });
    const topUpBtn = cloudCard.createEl("button", {
      cls: "verso-btn verso-btn-primary verso-quota-btn",
      text: t("quotaBtnTopUp"),
      attr: { type: "button" },
    });
    topUpBtn.addEventListener("click", () => {
      this.close();
      this.options.onChooseTopUp();
      window.open(this.options.activateUrl, "_blank");
    });

    // Option 2: Switch to free Local AI (Ollama / LM Studio / Claude Code / BYOK)
    const localCard = cards.createDiv({ cls: "verso-quota-card" });
    localCard.createDiv({ cls: "verso-quota-card-title", text: t("quotaLocalCardTitle") });
    localCard.createDiv({ cls: "verso-quota-card-meta", text: t("quotaLocalCardMeta") });
    const localBtn = localCard.createEl("button", {
      cls: "verso-btn verso-quota-btn",
      text: t("quotaBtnLocal"),
      attr: { type: "button" },
    });
    localBtn.addEventListener("click", () => {
      this.close();
      this.options.onChooseLocalAi();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

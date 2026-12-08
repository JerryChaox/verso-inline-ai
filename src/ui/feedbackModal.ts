import { App, Modal, Notice, requestUrl } from "obsidian";
import {
  buildFeedbackPayload,
  DISCORD_INVITE_URL,
  FEEDBACK_MAX_CONTACT,
  FEEDBACK_MAX_MESSAGE,
  FeedbackEnvironment,
  FeedbackSentiment,
  formatFeedbackEnvironment,
} from "../core/feedback";
import { t } from "../i18n";

export interface FeedbackModalOptions {
  cloudBaseUrl: string;
  environment: FeedbackEnvironment;
  sentiment?: FeedbackSentiment;
  /** Already-redacted context (e.g. an error summary) the user can keep, edit or delete. */
  context?: string;
}

/** Nothing leaves the device until the user clicks Send; the metadata line shows exactly what goes along. */
export class FeedbackModal extends Modal {
  private sentiment: FeedbackSentiment;
  private sending = false;

  constructor(
    app: App,
    private options: FeedbackModalOptions,
  ) {
    super(app);
    this.sentiment = options.sentiment ?? "love";
  }

  onOpen(): void {
    const { contentEl } = this;
    this.modalEl.addClass("verso-feedback-modal");
    this.titleEl.setText(t("feedbackTitle"));

    const chips = contentEl.createDiv({ cls: "verso-feedback-chips" });
    const chipDefs: Array<[FeedbackSentiment, string]> = [
      ["love", t("feedbackChipLove")],
      ["issue", t("feedbackChipIssue")],
      ["idea", t("feedbackChipIdea")],
    ];
    const chipEls = chipDefs.map(([id, label]) => {
      const chip = chips.createEl("button", { cls: "verso-feedback-chip", text: label, attr: { type: "button" } });
      chip.toggleClass("is-active", id === this.sentiment);
      chip.addEventListener("click", () => {
        this.sentiment = id;
        chipEls.forEach((el, i) => el.toggleClass("is-active", chipDefs[i][0] === id));
      });
      return chip;
    });

    const message = contentEl.createEl("textarea", {
      cls: "verso-feedback-message",
      attr: { rows: "6", maxlength: String(FEEDBACK_MAX_MESSAGE), placeholder: t("feedbackMessagePlaceholder") },
    });
    if (this.options.context) message.value = `\n\n${t("feedbackErrorContext")}: ${this.options.context}`;

    const contact = contentEl.createEl("input", {
      cls: "verso-feedback-contact",
      attr: { type: "text", maxlength: String(FEEDBACK_MAX_CONTACT), placeholder: t("feedbackContactPlaceholder") },
    });

    contentEl.createDiv({
      cls: "verso-feedback-meta",
      text: t("feedbackWillInclude", { meta: formatFeedbackEnvironment(this.options.environment) }),
    });

    const actions = contentEl.createDiv({ cls: "verso-feedback-actions" });
    const discord = actions.createEl("button", { text: t("btnJoinDiscord"), attr: { type: "button" } });
    discord.addEventListener("click", () => window.open(DISCORD_INVITE_URL, "_blank"));
    const send = actions.createEl("button", { cls: "mod-cta", text: t("feedbackSend"), attr: { type: "button" } });

    const syncSendState = () => {
      send.disabled = this.sending || message.value.trim().length === 0;
    };
    message.addEventListener("input", syncSendState);
    syncSendState();

    send.addEventListener("click", () => {
      if (send.disabled) return;
      this.sending = true;
      send.setText(t("feedbackSending"));
      syncSendState();
      void this.submit(message.value, contact.value).then((sent) => {
        this.sending = false;
        send.setText(t("feedbackSend"));
        syncSendState();
        if (sent) this.close();
      });
    });

    message.focus();
    message.setSelectionRange(0, 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async submit(message: string, contact: string): Promise<boolean> {
    const payload = buildFeedbackPayload({ sentiment: this.sentiment, message, contact }, this.options.environment);
    try {
      const res = await requestUrl({
        url: `${this.options.cloudBaseUrl}/v1/feedback`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        throw: false,
      });
      if (res.status === 200) {
        new Notice(t("feedbackThanks"));
        return true;
      }
      new Notice(res.status === 429 ? t("feedbackRateLimited") : t("feedbackFailed", { error: `HTTP ${res.status}` }), 8000);
    } catch (err) {
      new Notice(t("feedbackFailed", { error: err instanceof Error ? err.message : String(err) }), 8000);
    }
    return false;
  }
}

import { App, Modal } from "obsidian";
import { EngineMode, TaskTarget, WriteMode } from "../types";

export interface PromptModalOptions {
  target: TaskTarget;
  contextLabel: string;
  contextPreview?: string;
  defaultWriteMode: WriteMode;
  engineMode: EngineMode;
  onSubmit: (instruction: string, writeMode: WriteMode) => void;
}

export class VersoPromptModal extends Modal {
  private writeMode: WriteMode;

  constructor(
    app: App,
    private options: PromptModalOptions,
  ) {
    super(app);
    this.writeMode = options.target.writeMode ?? options.defaultWriteMode;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("verso-prompt-modal");

    const topBar = contentEl.createDiv({ cls: "verso-modal-top" });
    topBar.createSpan({ cls: "verso-modal-badge", text: `✦ ${this.options.contextLabel}` });

    if (this.options.contextPreview) {
      const preview = contentEl.createDiv({ cls: "verso-modal-preview" });
      preview.textContent =
        this.options.contextPreview.length > 260
          ? `${this.options.contextPreview.slice(0, 260)}…`
          : this.options.contextPreview;
    }

    const textarea = contentEl.createEl("textarea", {
      cls: "verso-modal-textarea",
      attr: {
        rows: "3",
        placeholder: "@ Ask Verso Agent what to research, edit, visualize, or connect…",
      },
    });

    const footer = contentEl.createDiv({ cls: "verso-modal-footer" });

    if (this.options.target.kind !== "canvas") {
      const modeToggle = footer.createDiv({ cls: "verso-mode-pills" });
      const sugBtn = modeToggle.createEl("button", {
        cls: `verso-pill-btn ${this.writeMode === "suggestion" ? "is-active" : ""}`,
        text: "Suggestion Diff",
      });
      const dirBtn = modeToggle.createEl("button", {
        cls: `verso-pill-btn ${this.writeMode === "direct" ? "is-active" : ""}`,
        text: "Direct Edit",
      });

      const syncButtons = () => {
        sugBtn.toggleClass("is-active", this.writeMode === "suggestion");
        dirBtn.toggleClass("is-active", this.writeMode === "direct");
      };
      sugBtn.addEventListener("click", (e) => {
        e.preventDefault();
        this.writeMode = "suggestion";
        syncButtons();
      });
      dirBtn.addEventListener("click", (e) => {
        e.preventDefault();
        this.writeMode = "direct";
        syncButtons();
      });
    } else {
      footer.createSpan({
        cls: "verso-modal-hint",
        text: "Agent will read selected cards and mutate canvas directly.",
      });
    }

    const actions = footer.createDiv({ cls: "verso-modal-actions" });
    const cancelBtn = actions.createEl("button", { cls: "verso-btn", text: "Cancel" });
    const sendBtn = actions.createEl("button", {
      cls: "verso-btn verso-btn-primary",
      text: "Send ↵",
    });

    const submit = () => {
      const text = textarea.value.trim();
      if (!text) return;
      this.close();
      this.options.onSubmit(text, this.writeMode);
    };

    cancelBtn.addEventListener("click", () => this.close());
    sendBtn.addEventListener("click", submit);
    textarea.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submit();
      }
    });

    setTimeout(() => textarea.focus(), 20);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

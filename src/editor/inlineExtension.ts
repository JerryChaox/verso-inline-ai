import { syntaxTree } from "@codemirror/language";
import {
  EditorState,
  Extension,
  Prec,
  Range,
  StateEffect,
  StateField,
} from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, WidgetType, keymap } from "@codemirror/view";
import { App, Component, MarkdownRenderer, editorInfoField } from "obsidian";
import { findVerbatimRange } from "../core/revision";
import { t } from "../i18n";
import { VersoStore } from "../state/store";
import { CommentThread, PendingSuggestion } from "../types";
import {
  findInlineDirectiveInLine,
  isExcludedSyntaxNodeName,
  selectThreadDecorations,
} from "./inlineDetection";

export const versoRefreshEffect = StateEffect.define<void>();
export const versoDismissDraftEffect = StateEffect.define<number>();

export interface InlineExtensionCallbacks {
  onSubmitDirective: (payload: {
    notePath: string;
    anchorText: string;
    instruction: string;
    lineNumber: number;
  }) => void;
  onReplyThread: (commentId: string, replyText: string) => void;
  onResolveThread: (commentId: string) => void;
  onFeedbackForError: (thread: CommentThread) => void;
  onReviewSuggestion: (suggestionId: string, decision: "accept" | "reject") => void;
}

class DraftHintWidget extends WidgetType {
  toDOM(): HTMLElement {
    return createSpan({
      cls: "verso-inline-hint",
      text: t("inlineDraftHint"),
    });
  }
}

class WorkingBadgeWidget extends WidgetType {
  constructor(
    private commentId: string,
    private label: string,
  ) {
    super();
  }

  eq(other: WorkingBadgeWidget): boolean {
    return other.commentId === this.commentId && other.label === this.label;
  }

  toDOM(): HTMLElement {
    return createSpan({
      cls: "verso-working-pill",
      text: `✦ ${this.label}`,
      attr: { "data-comment-id": this.commentId },
    });
  }
}

class ErrorBadgeWidget extends WidgetType {
  constructor(
    private thread: CommentThread,
    private callbacks: InlineExtensionCallbacks,
  ) {
    super();
  }

  eq(other: ErrorBadgeWidget): boolean {
    return other.thread.id === this.thread.id && other.thread.lastError === this.thread.lastError;
  }

  toDOM(): HTMLElement {
    const pill = createSpan({
      cls: "verso-error-pill",
      attr: { "data-comment-id": this.thread.id, title: this.thread.lastError ?? "" },
    });
    pill.createSpan({ cls: "verso-error-text", text: `⚠ ${this.thread.lastError ?? ""}` });

    const retry = pill.createEl("button", { cls: "verso-error-action", text: t("inlineErrorRetry") });
    retry.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const { path, anchorText, lineNumber } = this.thread.target;
      const instruction = this.thread.messages.find((m) => m.author === "human")?.text ?? "";
      if (!anchorText || !instruction) return;
      this.callbacks.onSubmitDirective({
        notePath: path,
        anchorText,
        instruction,
        lineNumber: lineNumber ?? 0,
      });
    });

    const dismiss = pill.createEl("button", {
      cls: "verso-error-action",
      text: t("inlineErrorDismiss"),
    });
    dismiss.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onResolveThread(this.thread.id);
    });

    const feedback = pill.createEl("button", {
      cls: "verso-error-action",
      text: t("inlineErrorFeedback"),
    });
    feedback.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onFeedbackForError(this.thread);
    });
    return pill;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class ClarificationWidget extends WidgetType {
  constructor(
    private thread: CommentThread,
    private callbacks: InlineExtensionCallbacks,
  ) {
    super();
  }

  eq(other: ClarificationWidget): boolean {
    return (
      other.thread.id === this.thread.id &&
      other.thread.updatedAt === this.thread.updatedAt &&
      other.thread.messages.length === this.thread.messages.length
    );
  }

  toDOM(): HTMLElement {
    const card = createDiv({ cls: "verso-clarification-card" });

    card.createDiv({
      cls: "verso-clarification-header",
      text: t("inlineAwaitingTitle"),
    });

    const lastAi = [...this.thread.messages].reverse().find((m) => m.author === "ai");
    card.createDiv({
      cls: "verso-clarification-body",
      text: lastAi?.text ?? "",
    });

    const form = card.createDiv({ cls: "verso-clarification-actions" });

    const input = form.createEl("input", {
      cls: "verso-clarification-input",
      type: "text",
      placeholder: t("inlineReplyPlaceholder"),
    });
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter" && input.value.trim()) {
        ev.preventDefault();
        this.callbacks.onReplyThread(this.thread.id, input.value.trim());
      }
    });

    const sendBtn = form.createEl("button", {
      cls: "verso-btn verso-btn-primary",
      text: t("inlineReplyBtn"),
    });
    sendBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (input.value.trim()) {
        this.callbacks.onReplyThread(this.thread.id, input.value.trim());
      }
    });

    const resolveBtn = form.createEl("button", {
      cls: "verso-btn",
      text: t("inlineResolveBtn"),
    });
    resolveBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onResolveThread(this.thread.id);
    });

    return card;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function renderRichContent(
  app: App,
  content: string,
  container: HTMLElement,
  sourcePath: string,
  component: Component,
): void {
  const trimmed = content.trim();
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    const iframe = container.createEl("iframe", {
      cls: "verso-artifact-frame verso-artifact-frame-default",
      attr: { sandbox: "allow-scripts" },
    });
    iframe.srcdoc = trimmed;
    return;
  }
  void MarkdownRenderer.render(app, content, container, sourcePath, component);
}

function summarizeSourceLine(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= 44) return single;
  return `${single.slice(0, 44)}…`;
}

class SuggestionDiffWidget extends WidgetType {
  private renderComp: Component | null = null;

  constructor(
    private app: App,
    private suggestion: PendingSuggestion,
    private callbacks: InlineExtensionCallbacks,
  ) {
    super();
  }

  eq(other: SuggestionDiffWidget): boolean {
    return (
      other.suggestion.id === this.suggestion.id &&
      other.suggestion.status === this.suggestion.status &&
      other.suggestion.mode === this.suggestion.mode &&
      other.suggestion.replacementText === this.suggestion.replacementText
    );
  }

  toDOM(): HTMLElement {
    this.renderComp?.unload();
    this.renderComp = new Component();
    this.renderComp.load();

    const wrap = createDiv({
      cls: "verso-suggestion-block verso-suggestion-card",
      attr: { "data-suggestion-id": this.suggestion.id },
    });

    // 1. Compact top bar with rationale + Accept / Reject buttons
    const bar = wrap.createDiv({ cls: "verso-suggestion-bar" });

    bar.createSpan({
      cls: "verso-suggestion-title",
      text: this.suggestion.rationale
        ? `✦ ${this.suggestion.rationale}`
        : t("diffDefaultTitle"),
    });

    const actions = bar.createDiv({ cls: "verso-suggestion-actions" });

    const acceptBtn = actions.createEl("button", {
      cls: "verso-btn verso-btn-accept",
      text: t("diffAccept"),
    });
    acceptBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onReviewSuggestion(this.suggestion.id, "accept");
    });

    const rejectBtn = actions.createEl("button", {
      cls: "verso-btn verso-btn-reject",
      text: t("diffReject"),
    });
    rejectBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onReviewSuggestion(this.suggestion.id, "reject");
    });

    // 2. Original / Source section — omitted for pure append suggestions; collapsed by default otherwise
    const sourceText = this.suggestion.targetText;
    if (this.suggestion.mode !== "append" && sourceText.length > 0) {
      const sourceLineCount = Math.max(1, sourceText.replace(/\r\n/g, "\n").split("\n").length);
      const sourceWrap = wrap.createDiv({ cls: "verso-diff-section verso-diff-source-wrap" });

      const sourceToggle = sourceWrap.createEl("button", {
        cls: "verso-diff-source-toggle",
        type: "button",
      });

      const chevron = sourceToggle.createSpan({
        cls: "verso-diff-chevron",
        text: "▸",
      });

      sourceToggle.createSpan({
        cls: "verso-diff-pill verso-diff-pill-source",
        text: t("diffOriginal"),
      });

      sourceToggle.createSpan({
        cls: "verso-diff-source-summary",
        text:
          sourceLineCount > 1
            ? `${t("diffExpandOriginal", { count: sourceLineCount })} · ${summarizeSourceLine(sourceText)}`
            : summarizeSourceLine(sourceText),
      });

      const sourceBody = sourceWrap.createDiv({ cls: "verso-diff-source-body markdown-rendered" });
      let sourceRendered = false;

      const toggleSource = () => {
        const expanded = sourceWrap.classList.toggle("is-expanded");
        chevron.textContent = expanded ? "▾" : "▸";
        if (expanded && !sourceRendered && this.renderComp) {
          sourceRendered = true;
          renderRichContent(
            this.app,
            sourceText,
            sourceBody,
            this.suggestion.notePath,
            this.renderComp,
          );
        }
      };
      sourceToggle.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleSource();
      });
      if (this.suggestion.expandOriginal) toggleSource();
    }

    // 3. Proposed / New content section — richly rendered by default with emerald left gutter bar
    const proposedWrap = wrap.createDiv({ cls: "verso-diff-section verso-diff-proposed-wrap" });

    const proposedMeta = proposedWrap.createDiv({ cls: "verso-diff-proposed-meta" });
    proposedMeta.createSpan({
      cls: "verso-diff-pill verso-diff-pill-added",
      text: t("diffAdded"),
    });

    const proposedBody = proposedWrap.createDiv({
      cls: "verso-diff-proposed-body markdown-rendered",
    });
    renderRichContent(
      this.app,
      this.suggestion.replacementText,
      proposedBody,
      this.suggestion.notePath,
      this.renderComp,
    );

    return wrap;
  }

  destroy(): void {
    this.renderComp?.unload();
    this.renderComp = null;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function isCursorInExcludedSyntax(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, -1);
  while (node) {
    if (isExcludedSyntaxNodeName(node.name)) return true;
    node = node.parent;
  }
  return false;
}

function getActiveDirective(
  state: EditorState,
  triggerPrefix: string,
  dismissedLine: number | null,
) {
  const sel = state.selection.main;
  if (!sel.empty) return null;
  const line = state.doc.lineAt(sel.head);
  if (dismissedLine === line.number) return null;
  if (isCursorInExcludedSyntax(state, sel.head)) return null;
  return findInlineDirectiveInLine(line.text, line.from, sel.head, triggerPrefix);
}

export function createVersoInlineExtension(
  app: App,
  store: VersoStore,
  callbacks: InlineExtensionCallbacks,
): Extension {
  const dismissedLineField = StateField.define<number | null>({
    create: () => null,
    update(value, tr) {
      for (const ef of tr.effects) {
        if (ef.is(versoDismissDraftEffect)) return ef.value;
      }
      if (tr.selection && value !== null) {
        const lineNum = tr.state.doc.lineAt(tr.state.selection.main.head).number;
        if (lineNum !== value) return null;
      }
      return value;
    },
  });

  const buildDecorations = (state: EditorState): DecorationSet => {
    const items: Range<Decoration>[] = [];
    const info = state.field(editorInfoField, false);
    const notePath = info?.file?.path;
    const fullText = state.doc.toString();

    const activeThreads = notePath ? store.getThreadsForPath(notePath, false) : [];
    const pendingSuggestions = notePath ? store.getPendingSuggestions(notePath) : [];

    // Track anchor ranges already claimed by suggestions or active threads
    const claimedRanges: Array<{ from: number; to: number }> = [];

    // 1. Pending Suggestions first: replace full-line source blocks in-place or dock append cards at bottom
    for (const suggestion of pendingSuggestions) {
      if (suggestion.mode === "append") {
        items.push(
          Decoration.widget({
            widget: new SuggestionDiffWidget(app, suggestion, callbacks),
            block: true,
            side: 1,
          }).range(state.doc.length),
        );
        continue;
      }

      const matched = findVerbatimRange(fullText, suggestion.targetText);
      if (!matched) continue;
      const { from: idx, to: end } = matched;
      const startLine = state.doc.lineAt(idx);
      const endLine = state.doc.lineAt(end);
      const coversFullLines =
        state.doc.sliceString(startLine.from, idx).trim() === "" &&
        state.doc.sliceString(end, endLine.to).trim() === "";

      if (coversFullLines) {
        claimedRanges.push({ from: startLine.from, to: endLine.to });
        items.push(
          Decoration.replace({
            widget: new SuggestionDiffWidget(app, suggestion, callbacks),
            block: true,
          }).range(startLine.from, endLine.to),
        );
      } else {
        claimedRanges.push({ from: idx, to: end });
        items.push(Decoration.mark({ class: "verso-suggestion-anchor" }).range(idx, end));
        items.push(
          Decoration.widget({
            widget: new SuggestionDiffWidget(app, suggestion, callbacks),
            block: true,
            side: 1,
          }).range(endLine.to),
        );
      }
    }

    // 2. Thread decorations (skip any anchor already owned by a suggestion)
    for (const { thread, kind, from, to } of selectThreadDecorations(
      activeThreads,
      fullText,
      claimedRanges,
    )) {
      claimedRanges.push({ from, to });
      if (kind === "working") {
        items.push(Decoration.mark({ class: "verso-inline-working" }).range(from, to));
        items.push(
          Decoration.widget({
            widget: new WorkingBadgeWidget(thread.id, thread.progressLabel || t("toolWorking")),
            side: 1,
          }).range(to),
        );
      } else if (kind === "awaiting") {
        const line = state.doc.lineAt(to);
        items.push(Decoration.mark({ class: "verso-inline-awaiting" }).range(from, to));
        items.push(
          Decoration.widget({
            widget: new ClarificationWidget(thread, callbacks),
            block: true,
            side: 1,
          }).range(line.to),
        );
      } else {
        items.push(
          Decoration.widget({
            widget: new ErrorBadgeWidget(thread, callbacks),
            side: 1,
          }).range(to),
        );
      }
    }

    // Active draft highlight + hint widget
    const dismissedLine = state.field(dismissedLineField, false) ?? null;
    const draft = getActiveDirective(state, store.settings.triggerPrefix, dismissedLine);
    if (draft) {
      const overlapsClaimed = claimedRanges.some(
        (r) => draft.from < r.to && draft.to > r.from,
      );
      if (!overlapsClaimed) {
        items.push(Decoration.mark({ class: "verso-inline-draft" }).range(draft.from, draft.to));
        items.push(
          Decoration.widget({
            widget: new DraftHintWidget(),
            side: 1,
          }).range(draft.to),
        );
      }
    }

    return Decoration.set(items, true);
  };

  const decorationField = StateField.define<DecorationSet>({
    create(state) {
      return buildDecorations(state);
    },
    update(deco, tr) {
      const needsRefresh =
        tr.docChanged ||
        tr.selection !== null ||
        tr.effects.some((e) => e.is(versoRefreshEffect) || e.is(versoDismissDraftEffect));
      if (!needsRefresh) return deco;
      return buildDecorations(tr.state);
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const inlineKeymap = Prec.highest(
    keymap.of([
      {
        key: "Enter",
        run(view) {
          const info = view.state.field(editorInfoField, false);
          const notePath = info?.file?.path;
          if (!notePath) return false;
          const dismissedLine = view.state.field(dismissedLineField, false) ?? null;
          const draft = getActiveDirective(
            view.state,
            store.settings.triggerPrefix,
            dismissedLine,
          );
          if (!draft || !draft.instruction) return false;

          // Avoid re-submitting if an active working thread already owns this exact anchor
          const alreadyWorking = store
            .getThreadsForPath(notePath, false)
            .some(
              (t) => t.status === "working" && t.target.anchorText === draft.rawText,
            );
          if (alreadyWorking) return false;

          const lineNumber = view.state.doc.lineAt(draft.from).number - 1;
          callbacks.onSubmitDirective({
            notePath,
            anchorText: draft.rawText,
            instruction: draft.instruction,
            lineNumber,
          });
          return true;
        },
      },
      {
        key: "Escape",
        run(view) {
          const dismissedLine = view.state.field(dismissedLineField, false) ?? null;
          const draft = getActiveDirective(
            view.state,
            store.settings.triggerPrefix,
            dismissedLine,
          );
          if (!draft) return false;
          const lineNumber = view.state.doc.lineAt(draft.from).number;
          view.dispatch({ effects: versoDismissDraftEffect.of(lineNumber) });
          return true;
        },
      },
    ]),
  );

  return [dismissedLineField, decorationField, inlineKeymap];
}

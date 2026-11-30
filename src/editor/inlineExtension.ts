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
import { VersoStore } from "../state/store";
import { CommentThread, PendingSuggestion } from "../types";
import { findInlineDirectiveInLine, isExcludedSyntaxNodeName } from "./inlineDetection";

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
  onReviewSuggestion: (suggestionId: string, decision: "accept" | "reject") => void;
}

class DraftHintWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "verso-inline-hint";
    span.textContent = "↵ send to agent · esc cancel";
    return span;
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
    const span = document.createElement("span");
    span.className = "verso-working-pill";
    span.setAttribute("data-comment-id", this.commentId);
    span.textContent = `✦ ${this.label}`;
    return span;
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
    const card = document.createElement("div");
    card.className = "verso-clarification-card";

    const header = document.createElement("div");
    header.className = "verso-clarification-header";
    header.textContent = "✦ Verso Agent · Awaiting your reply";
    card.appendChild(header);

    const lastAi = [...this.thread.messages].reverse().find((m) => m.author === "ai");
    const body = document.createElement("div");
    body.className = "verso-clarification-body";
    body.textContent = lastAi?.text ?? "";
    card.appendChild(body);

    const form = document.createElement("div");
    form.className = "verso-clarification-actions";

    const input = document.createElement("input");
    input.type = "text";
    input.className = "verso-clarification-input";
    input.placeholder = "Reply to agent…";
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter" && input.value.trim()) {
        ev.preventDefault();
        this.callbacks.onReplyThread(this.thread.id, input.value.trim());
      }
    });
    form.appendChild(input);

    const sendBtn = document.createElement("button");
    sendBtn.className = "verso-btn verso-btn-primary";
    sendBtn.textContent = "Reply";
    sendBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (input.value.trim()) {
        this.callbacks.onReplyThread(this.thread.id, input.value.trim());
      }
    });
    form.appendChild(sendBtn);

    const resolveBtn = document.createElement("button");
    resolveBtn.className = "verso-btn";
    resolveBtn.textContent = "Resolve";
    resolveBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onResolveThread(this.thread.id);
    });
    form.appendChild(resolveBtn);

    card.appendChild(form);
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
    const iframe = document.createElement("iframe");
    iframe.className = "verso-artifact-frame";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.style.height = "360px";
    iframe.srcdoc = trimmed;
    container.appendChild(iframe);
    return;
  }
  void MarkdownRenderer.render(app, content, container, sourcePath, component);
}

function summarizeSourceLine(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= 44) return single;
  return `${single.slice(0, 44)}…`;
}

function isChineseContent(suggestion: PendingSuggestion): boolean {
  const sample = `${suggestion.rationale ?? ""}${suggestion.targetText}${suggestion.replacementText.slice(0, 300)}`;
  return /[\u4e00-\u9fff]/.test(sample);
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
      other.suggestion.replacementText === this.suggestion.replacementText
    );
  }

  toDOM(): HTMLElement {
    this.renderComp?.unload();
    this.renderComp = new Component();
    this.renderComp.load();

    const zh = isChineseContent(this.suggestion);

    const wrap = document.createElement("div");
    wrap.className = "verso-suggestion-block verso-suggestion-card";
    wrap.setAttribute("data-suggestion-id", this.suggestion.id);

    // 1. Compact top bar with rationale + Accept / Reject buttons
    const bar = document.createElement("div");
    bar.className = "verso-suggestion-bar";

    const title = document.createElement("span");
    title.className = "verso-suggestion-title";
    title.textContent = this.suggestion.rationale
      ? `✦ ${this.suggestion.rationale}`
      : zh
        ? "✦ Verso 建议修改"
        : "✦ Verso Proposed Edit";
    bar.appendChild(title);

    const actions = document.createElement("div");
    actions.className = "verso-suggestion-actions";

    const acceptBtn = document.createElement("button");
    acceptBtn.className = "verso-btn verso-btn-accept";
    acceptBtn.textContent = zh ? "✓ 接受" : "✓ Accept";
    acceptBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onReviewSuggestion(this.suggestion.id, "accept");
    });

    const rejectBtn = document.createElement("button");
    rejectBtn.className = "verso-btn verso-btn-reject";
    rejectBtn.textContent = zh ? "✕ 拒绝" : "✕ Reject";
    rejectBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.callbacks.onReviewSuggestion(this.suggestion.id, "reject");
    });

    actions.appendChild(acceptBtn);
    actions.appendChild(rejectBtn);
    bar.appendChild(actions);
    wrap.appendChild(bar);

    // 2. Original / Source section — collapsed by default with coral left gutter bar
    const sourceText = this.suggestion.targetText;
    const sourceLineCount = Math.max(1, sourceText.split("\n").length);
    const sourceWrap = document.createElement("div");
    sourceWrap.className = "verso-diff-section verso-diff-source-wrap";

    const sourceToggle = document.createElement("button");
    sourceToggle.type = "button";
    sourceToggle.className = "verso-diff-source-toggle";

    const chevron = document.createElement("span");
    chevron.className = "verso-diff-chevron";
    chevron.textContent = "▸";

    const sourceBadge = document.createElement("span");
    sourceBadge.className = "verso-diff-pill verso-diff-pill-source";
    sourceBadge.textContent = zh ? "原文" : "Original";

    const sourceSummary = document.createElement("span");
    sourceSummary.className = "verso-diff-source-summary";
    sourceSummary.textContent =
      sourceLineCount > 1
        ? zh
          ? `已折叠 ${sourceLineCount} 行 · ${summarizeSourceLine(sourceText)}`
          : `${sourceLineCount} lines collapsed · ${summarizeSourceLine(sourceText)}`
        : summarizeSourceLine(sourceText);

    sourceToggle.appendChild(chevron);
    sourceToggle.appendChild(sourceBadge);
    sourceToggle.appendChild(sourceSummary);

    const sourceBody = document.createElement("div");
    sourceBody.className = "verso-diff-source-body markdown-rendered";
    let sourceRendered = false;

    sourceToggle.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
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
    });

    sourceWrap.appendChild(sourceToggle);
    sourceWrap.appendChild(sourceBody);
    wrap.appendChild(sourceWrap);

    // 3. Proposed / New content section — richly rendered by default with emerald left gutter bar
    const proposedWrap = document.createElement("div");
    proposedWrap.className = "verso-diff-section verso-diff-proposed-wrap";

    const proposedMeta = document.createElement("div");
    proposedMeta.className = "verso-diff-proposed-meta";
    const addedBadge = document.createElement("span");
    addedBadge.className = "verso-diff-pill verso-diff-pill-added";
    addedBadge.textContent = zh ? "新增渲染预览" : "Proposed Preview";
    proposedMeta.appendChild(addedBadge);
    proposedWrap.appendChild(proposedMeta);

    const proposedBody = document.createElement("div");
    proposedBody.className = "verso-diff-proposed-body markdown-rendered";
    renderRichContent(
      this.app,
      this.suggestion.replacementText,
      proposedBody,
      this.suggestion.notePath,
      this.renderComp,
    );
    proposedWrap.appendChild(proposedBody);

    wrap.appendChild(proposedWrap);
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

    // 1. Pending Suggestions first: replace full-line source blocks in-place with rendered collapsible diff
    for (const suggestion of pendingSuggestions) {
      const idx = fullText.indexOf(suggestion.targetText);
      if (idx === -1) continue;
      const end = idx + suggestion.targetText.length;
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

    // 2. Active working / awaiting_human threads (skip any already owned by a suggestion)
    for (const thread of activeThreads) {
      const anchor = thread.target.anchorText;
      if (!anchor) continue;
      const idx = fullText.indexOf(anchor);
      if (idx === -1) continue;
      const end = idx + anchor.length;
      const overlapsClaimed = claimedRanges.some((r) => idx < r.to && end > r.from);
      if (overlapsClaimed) continue;

      claimedRanges.push({ from: idx, to: end });

      if (thread.status === "working") {
        items.push(Decoration.mark({ class: "verso-inline-working" }).range(idx, end));
        items.push(
          Decoration.widget({
            widget: new WorkingBadgeWidget(thread.id, thread.progressLabel || "Working…"),
            side: 1,
          }).range(end),
        );
      } else if (thread.status === "awaiting_human") {
        const line = state.doc.lineAt(end);
        items.push(Decoration.mark({ class: "verso-inline-awaiting" }).range(idx, end));
        items.push(
          Decoration.widget({
            widget: new ClarificationWidget(thread, callbacks),
            block: true,
            side: 1,
          }).range(line.to),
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

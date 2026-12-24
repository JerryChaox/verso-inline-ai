import {
  App,
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  normalizePath,
} from "obsidian";
import { PdfRect } from "../core/pdfSubpath";
import { describeExecutionRoute } from "../core/routingInfo";
import { getLocale, t } from "../i18n";
import { VersoStore } from "../state/store";
import { TaskTarget } from "../types";
import { VersoPromptModal } from "./promptModal";

interface ObsidianCanvasNodeHandle {
  id: string;
  text?: string;
  file?: TFile;
  unknownData?: { type?: string; text?: string; file?: string };
}

interface ObsidianCanvasInstance {
  selection?: Set<ObsidianCanvasNodeHandle>;
  view?: { file?: TFile };
}

export interface ContextTriggerHandlers {
  onDispatchTask: (target: TaskTarget, instruction: string) => Promise<void>;
  ensureCompanionNote: (sourcePath: string, heading: string) => Promise<string>;
  resolvePdfTargetNote?: (pdfFile: TFile) => Promise<string>;
  extractPdfSelectionRect?: (sel: Selection | null, pageNum: number) => PdfRect | null;
  onClipPdfSelection?: (
    pdfFile: TFile,
    pageNum: number,
    selectedText: string,
    domSel: Selection | null,
    precomputedRect?: PdfRect | null,
  ) => Promise<void>;
}

export class VersoContextTriggers {
  private floatingBtn: HTMLElement | null = null;

  constructor(
    private plugin: Plugin,
    private app: App,
    private store: VersoStore,
    private handlers: ContextTriggerHandlers,
  ) {}

  registerAll(): void {
    // 1. Markdown editor context menu (selection or cursor line)
    this.plugin.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor, info) => {
        const file = info.file;
        if (!file) return;
        const selection = editor.getSelection().trim();
        const cursorLine = editor.getCursor().line;
        const lineText = editor.getLine(cursorLine).trim();
        const anchorText = selection || lineText;

        menu.addItem((item) => {
          item
            .setTitle(selection ? t("menuAskSelection") : t("menuAskNote"))
            .setIcon("sparkles")
            .onClick(() => {
              this.openPromptModal(
                {
                  kind: "markdown",
                  path: file.path,
                  anchorText: anchorText || undefined,
                  lineNumber: cursorLine,
                },
                selection
                  ? t("ctxMarkdownSelection", { name: file.basename })
                  : t("ctxMarkdownNote", { name: file.basename }),
                anchorText || undefined,
              );
            });
        });

        menu.addItem((item) => {
          item
            .setTitle(t("menuGenerateMap"))
            .setIcon("git-fork")
            .onClick(() => {
              void this.triggerGenerateInteractiveMap([file]);
            });
        });
      }),
    );

    // 2. Canvas single-node, marquee multi-selection, and edge context menus
    const ws = this.app.workspace as unknown as {
      on: (name: string, cb: (...args: unknown[]) => void) => ReturnType<App["workspace"]["on"]>;
    };

    this.plugin.registerEvent(
      ws.on("canvas:node-menu", (menuArg, nodeArg) => {
        const menu = menuArg as Menu;
        const node = nodeArg as ObsidianCanvasNodeHandle | undefined;
        const canvasFile = this.getActiveCanvasFile();
        if (!canvasFile || !node?.id) return;

        menu.addItem((item) => {
          item
            .setTitle(t("menuAskCard"))
            .setIcon("sparkles")
            .onClick(() => {
              const preview = node.text ?? node.file?.path ?? node.unknownData?.text ?? node.id;
              this.openPromptModal(
                {
                  kind: "canvas",
                  path: canvasFile.path,
                  selectedNodeIds: [node.id],
                },
                t("ctxCanvasCard", { name: canvasFile.basename }),
                preview,
              );
            });
        });
      }),
    );

    this.plugin.registerEvent(
      ws.on("canvas:selection-menu", (menuArg, canvasArg) => {
        const menu = menuArg as Menu;
        const canvas = canvasArg as ObsidianCanvasInstance | undefined;
        const canvasFile = canvas?.view?.file ?? this.getActiveCanvasFile();
        if (!canvasFile) return;

        const selectedIds = this.extractSelectedNodeIds(canvas);
        if (selectedIds.length === 0) return;

        menu.addItem((item) => {
          item
            .setTitle(t("menuAskCards", { count: selectedIds.length }))
            .setIcon("sparkles")
            .onClick(() => {
              this.openPromptModal(
                {
                  kind: "canvas",
                  path: canvasFile.path,
                  selectedNodeIds: selectedIds,
                },
                t("ctxCanvasSelection", { count: selectedIds.length }),
                `Selected node IDs: ${selectedIds.join(", ")}`,
              );
            });
        });
      }),
    );

    this.plugin.registerEvent(
      ws.on("canvas:edge-menu", (menuArg, edgeArg) => {
        const menu = menuArg as Menu;
        const edge = edgeArg as { id?: string } | undefined;
        const canvasFile = this.getActiveCanvasFile();
        if (!canvasFile || !edge?.id) return;

        menu.addItem((item) => {
          item
            .setTitle(t("menuAskEdge"))
            .setIcon("sparkles")
            .onClick(() => {
              this.openPromptModal(
                {
                  kind: "canvas",
                  path: canvasFile.path,
                  selectedEdgeIds: [edge.id!],
                },
                t("ctxCanvasEdge", { name: canvasFile.basename }),
                `Edge ID: ${edge.id}`,
              );
            });
        });
      }),
    );

    // 3. File Explorer single & multi-file context menu
    this.plugin.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
        menu.addItem((item) => {
          item
            .setTitle(t("menuAskNote"))
            .setIcon("sparkles")
            .onClick(() => {
              void this.triggerForFiles([file]);
            });
        });
        if (file instanceof TFile && (file.extension === "md" || file.extension === "pdf")) {
          menu.addItem((item) => {
            item
              .setTitle(t("menuGenerateMap"))
              .setIcon("git-fork")
              .onClick(() => {
                void this.triggerGenerateInteractiveMap([file]);
              });
          });
        }
      }),
    );

    this.plugin.registerEvent(
      this.app.workspace.on("files-menu", (menu: Menu, files: TAbstractFile[]) => {
        if (!files || files.length === 0) return;
        menu.addItem((item) => {
          item
            .setTitle(t("menuAskItems", { count: files.length }))
            .setIcon("sparkles")
            .onClick(() => {
              void this.triggerForFiles(files);
            });
        });
        menu.addItem((item) => {
          item
            .setTitle(t("menuGenerateMap"))
            .setIcon("git-fork")
            .onClick(() => {
              void this.triggerGenerateInteractiveMap(files);
            });
        });
      }),
    );

    // 4. Floating selection pill for Reading View & PDF Viewer
    this.plugin.registerDomEvent(document, "mouseup", (ev: MouseEvent) => {
      if (this.floatingBtn && ev.target instanceof Node && this.floatingBtn.contains(ev.target)) return;
      window.setTimeout(() => this.maybeShowSelectionPill(ev), 10);
    });

    this.plugin.registerDomEvent(document, "mousedown", (ev: MouseEvent) => {
      if (this.floatingBtn && ev.target instanceof Node && !this.floatingBtn.contains(ev.target)) {
        this.hideFloatingPill();
      }
    });
  }

  /**
   * Global hotkey entry (`Cmd/Ctrl + Shift + @`): works across Markdown, Reading View,
   * Canvas marquee selection, and PDF selection!
   */
  async triggerFromActiveView(): Promise<void> {
    const activeLeaf = this.app.workspace.getMostRecentLeaf();
    if (!activeLeaf) {
      new Notice("No active view for Verso Agent.");
      return;
    }

    const viewType = activeLeaf.view.getViewType();

    // Case A: Canvas
    if (viewType === "canvas") {
      const canvasView = activeLeaf.view as unknown as {
        file?: TFile;
        canvas?: ObsidianCanvasInstance;
      };
      const file = canvasView.file;
      if (!file) return;
      const selectedIds = this.extractSelectedNodeIds(canvasView.canvas);
      this.openPromptModal(
        {
          kind: "canvas",
          path: file.path,
          selectedNodeIds: selectedIds,
        },
        selectedIds.length > 0
          ? `Canvas · ${selectedIds.length} cards selected`
          : `Canvas · ${file.basename}`,
        selectedIds.length > 0
          ? `Selected nodes: ${selectedIds.join(", ")}`
          : "Entire canvas in scope",
      );
      return;
    }

    // Case B: PDF Viewer
    if (viewType === "pdf") {
      const pdfFile = (activeLeaf.view as unknown as { file?: TFile }).file;
      if (!pdfFile) return;
      const sel = window.getSelection();
      const selectedText = sel?.toString().trim() ?? "";
      const pageNum = this.detectPdfPageFromSelection(sel) ?? 1;
      await this.openPdfPrompt(pdfFile, pageNum, selectedText);
      return;
    }

    // Case C: Markdown (Live Preview, Source, or Reading View)
    if (activeLeaf.view instanceof MarkdownView && activeLeaf.view.file) {
      const view = activeLeaf.view;
      const file = view.file;
      if (!file) return;
      const mode = view.getMode();
      if (mode === "preview") {
        const selectedText = window.getSelection()?.toString().trim() ?? "";
        this.openPromptModal(
          {
            kind: "markdown",
            path: file.path,
            anchorText: selectedText || undefined,
          },
          `Reading View · ${file.basename}`,
          selectedText || "Whole note",
        );
      } else {
        const editor = view.editor;
        const selection = editor.getSelection().trim();
        const cursorLine = editor.getCursor().line;
        const anchorText = selection || editor.getLine(cursorLine).trim();
        this.openPromptModal(
          {
            kind: "markdown",
            path: file.path,
            anchorText: anchorText || undefined,
            lineNumber: cursorLine,
          },
          selection ? `Selection · ${file.basename}` : `Note · ${file.basename}`,
          anchorText || undefined,
        );
      }
      return;
    }

    new Notice(`Verso Agent: unsupported view type "${viewType}".`);
  }

  /**
   * One-click Interactive Map generator: works from the active Markdown note,
   * active PDF viewer, or single/multi-file selection in File Explorer.
   */
  async triggerGenerateInteractiveMap(files?: TAbstractFile[]): Promise<void> {
    const isZh = getLocale() === "zh";
    const singleMapInstruction = isZh
      ? "把当前笔记的核心结构（以及关联的 PDF 页码）整理成一张可点击的 ```verso-map 交互图谱，追加在笔记末尾。每个节点都绑定真实的笔记行号 ranges（对照 sectionLines）和对应的 PDF 页码/短引文 quote。"
      : "Synthesize this note's core structure (and any linked PDF pages) into a clickable ```verso-map interactive diagram appended at the bottom of the note. Ground every node with real 1-based line ranges (using sectionLines) and PDF page/quote anchors where applicable.";

    // Case 1: Explicit files from context menu
    if (files && files.length > 0) {
      if (files.length === 1 && files[0] instanceof TFile && files[0].extension === "md") {
        await this.handlers.onDispatchTask(
          { kind: "markdown", path: files[0].path, writeMode: "suggestion" },
          singleMapInstruction,
        );
        return;
      }
      if (files.length === 1 && files[0] instanceof TFile && files[0].extension === "pdf") {
        const pdfFile = files[0];
        const targetNotePath = this.handlers.resolvePdfTargetNote
          ? await this.handlers.resolvePdfTargetNote(pdfFile)
          : await this.handlers.ensureCompanionNote(pdfFile.path, pdfFile.basename);
        const pdfMapInstruction = isZh
          ? `结合论文 PDF "${pdfFile.path}" 和笔记内容，在笔记末尾生成一张可点击的 \`\`\`verso-map 交互图谱，每个核心模块绑定对应的 PDF 页码、短引文 quote 以及笔记行号。`
          : `Create a clickable \`\`\`verso-map interactive diagram at the bottom of the note mapping the core ideas of "${pdfFile.path}", anchoring each node to real PDF pages, short quotes, and note line ranges.`;
        await this.handlers.onDispatchTask(
          {
            kind: "pdf",
            path: targetNotePath,
            sourcePdfPath: pdfFile.path,
            pdfPage: 1,
            writeMode: "suggestion",
          },
          pdfMapInstruction,
        );
        return;
      }

      const filePaths = files.map((f) => f.path);
      const firstBase = files[0].name.replace(/\.[^.]+$/, "");
      const targetPath = await this.handlers.ensureCompanionNote(
        filePaths[0],
        `${firstBase} - Interactive Map`,
      );
      const multiInstruction = isZh
        ? `读取以下文件（${filePaths.join("、")}），在笔记末尾生成一张跨文件可点击的 \`\`\`verso-map 交互图谱，把每篇笔记的核心观点串联起来，并为每个节点绑定对应文件的真实行号 ranges。`
        : `Read these files (${filePaths.join(", ")}) and generate a cross-note clickable \`\`\`verso-map interactive diagram at the bottom of the note connecting their key concepts, grounding each node with real file paths and 1-based line ranges.`;
      await this.handlers.onDispatchTask(
        { kind: "files", path: targetPath, filePaths, writeMode: "suggestion" },
        multiInstruction,
      );
      return;
    }

    // Case 2: Active workspace leaf (Command Palette)
    const activeLeaf = this.app.workspace.getMostRecentLeaf();
    if (!activeLeaf) {
      new Notice(t("mapNeedActiveNote"));
      return;
    }
    const viewType = activeLeaf.view.getViewType();
    if (viewType === "pdf") {
      const pdfFile = (activeLeaf.view as unknown as { file?: TFile }).file;
      if (pdfFile) {
        await this.triggerGenerateInteractiveMap([pdfFile]);
        return;
      }
    }
    if (activeLeaf.view instanceof MarkdownView && activeLeaf.view.file) {
      await this.triggerGenerateInteractiveMap([activeLeaf.view.file]);
      return;
    }
    new Notice(t("mapNeedActiveNote"));
  }

  private async triggerForFiles(files: TAbstractFile[]): Promise<void> {
    const paths = files.map((f) => f.path);
    const first = files[0];
    if (files.length === 1 && first instanceof TFile && first.extension === "canvas") {
      this.openPromptModal(
        { kind: "canvas", path: first.path },
        `Canvas · ${first.basename}`,
        first.path,
      );
      return;
    }

    let targetNotePath: string;
    if (files.length === 1 && first instanceof TFile && first.extension === "md") {
      targetNotePath = first.path;
    } else if (
      files.length === 1 &&
      first instanceof TFile &&
      first.extension === "pdf" &&
      this.handlers.resolvePdfTargetNote
    ) {
      targetNotePath = await this.handlers.resolvePdfTargetNote(first);
    } else {
      const activeMd = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
      targetNotePath =
        activeMd?.path ??
        (await this.handlers.ensureCompanionNote(
          first.path,
          `Research Notes — ${first.name}`,
        ));
    }

    this.openPromptModal(
      {
        kind: "files",
        path: targetNotePath,
        filePaths: paths,
      },
      paths.length === 1 ? `File · ${first.name}` : `${paths.length} Vault Items`,
      paths.join("\n"),
    );
  }

  private async openPdfPrompt(
    pdfFile: TFile,
    pageNum: number,
    selectedText: string,
    opts?: {
      targetNotePath?: string;
      pdfRect?: string;
      clipImagePath?: string;
      anchorTextOverride?: string;
    },
  ): Promise<void> {
    const targetPath =
      opts?.targetNotePath ??
      (this.handlers.resolvePdfTargetNote
        ? await this.handlers.resolvePdfTargetNote(pdfFile)
        : await this.handlers.ensureCompanionNote(
            pdfFile.path,
            `${pdfFile.basename} — Research Notes`,
          ));
    this.openPromptModal(
      {
        kind: "pdf",
        path: targetPath,
        sourcePdfPath: pdfFile.path,
        pdfPage: pageNum,
        pdfRect: opts?.pdfRect,
        pdfClipImagePath: opts?.clipImagePath,
        anchorText: opts?.anchorTextOverride ?? (selectedText || undefined),
      },
      `PDF · ${pdfFile.basename} (p.${pageNum}) → ${normalizePath(targetPath)}`,
      selectedText || `Page ${pageNum} of ${pdfFile.path}`,
    );
  }

  openPdfFigurePrompt(payload: {
    targetNotePath: string;
    pdfPath: string;
    page: number;
    pdfRect?: string;
    clipImagePath?: string;
    insertedAnchor?: string;
  }): void {
    const file = this.app.vault.getAbstractFileByPath(payload.pdfPath);
    if (!(file instanceof TFile)) return;
    void this.openPdfPrompt(file, payload.page, "", {
      targetNotePath: payload.targetNotePath,
      pdfRect: payload.pdfRect,
      clipImagePath: payload.clipImagePath,
      anchorTextOverride: payload.insertedAnchor,
    });
  }

  private openPromptModal(
    target: TaskTarget,
    contextLabel: string,
    contextPreview?: string,
  ): void {
    const modal = new VersoPromptModal(this.app, {
      target,
      contextLabel,
      contextPreview,
      defaultWriteMode: this.store.settings.defaultWriteMode,
      engineMode: this.store.settings.engineMode,
      routeInfo: describeExecutionRoute(this.store.settings, getLocale()),
      onSubmit: (instruction, writeMode) => {
        void this.handlers.onDispatchTask({ ...target, writeMode }, instruction);
      },
    });
    modal.open();
  }

  private maybeShowSelectionPill(ev: MouseEvent): void {
    // Never spawn a second text-selection bar during or right after Alt+Drag PDF figure crop
    if (
      ev.altKey ||
      document.querySelector(".verso-pdf-marquee") ||
      document.querySelector('.verso-pdf-action-bar[data-verso-bar="crop"]')
    ) {
      this.hideFloatingPill();
      return;
    }

    const targetEl = ev.target instanceof HTMLElement ? ev.target : null;
    if (!targetEl) return;

    const inPdf = Boolean(targetEl.closest(".pdfViewer, .pdf-viewer, .pdf-viewer-container, .pdf-container"));
    const inReading = Boolean(targetEl.closest(".markdown-preview-view"));
    const inEditor = Boolean(targetEl.closest(".markdown-source-view .cm-content"));
    if (!inPdf && !inReading && !inEditor) {
      this.hideFloatingPill();
      return;
    }

    const activeLeaf = this.app.workspace.getMostRecentLeaf();
    if (!activeLeaf) return;

    let selectedText = "";
    let cursorLine: number | undefined;
    const domSel = window.getSelection();

    if (inEditor && activeLeaf.view instanceof MarkdownView) {
      selectedText = activeLeaf.view.editor.getSelection().trim();
      cursorLine = activeLeaf.view.editor.getCursor("to").line;
    } else {
      selectedText = domSel?.toString().trim() ?? "";
    }

    if (!selectedText || selectedText.length < 2) {
      this.hideFloatingPill();
      return;
    }

    this.hideFloatingPill();
    const leftPx = Math.min(ev.clientX + 10, window.innerWidth - (inPdf ? 250 : 150));
    const topPx = Math.max(ev.clientY - 40, 12);

    if (inPdf && this.handlers.onClipPdfSelection) {
      const pdfFile = this.getPdfFileFromTarget(targetEl) ?? (activeLeaf.view as unknown as { file?: TFile }).file;
      if (!pdfFile) return;
      const pageNum = this.detectPdfPageFromSelection(domSel) ?? 1;
      const capturedRect = this.handlers.extractPdfSelectionRect?.(domSel, pageNum) ?? null;

      const bar = document.body.createDiv({ cls: "verso-pdf-action-bar" });
      bar.setCssStyles({ left: `${leftPx}px`, top: `${topPx}px` });
      bar.addEventListener("mousedown", (mdEv) => {
        mdEv.preventDefault();
        mdEv.stopPropagation();
      });

      const clipBtn = bar.createEl("button", {
        cls: "verso-pdf-action-btn",
        text: t("floatingClipPdfBtn"),
        attr: { type: "button" },
      });
      clipBtn.addEventListener("click", (clickEv) => {
        clickEv.preventDefault();
        clickEv.stopPropagation();
        this.hideFloatingPill();
        void this.handlers.onClipPdfSelection?.(pdfFile, pageNum, selectedText, domSel, capturedRect);
      });

      const askBtn = bar.createEl("button", {
        cls: "verso-pdf-action-btn is-primary",
        text: t("floatingAskBtn"),
        attr: { type: "button" },
      });
      askBtn.addEventListener("click", (clickEv) => {
        clickEv.preventDefault();
        clickEv.stopPropagation();
        this.hideFloatingPill();
        void this.openPdfPrompt(pdfFile, pageNum, selectedText);
      });

      this.floatingBtn = bar;
      return;
    }

    const btn = document.body.createEl("button", {
      cls: "verso-floating-trigger",
      text: t("floatingAskBtn"),
      attr: { type: "button" },
    });
    btn.setCssStyles({ left: `${leftPx}px`, top: `${topPx}px` });

    btn.addEventListener("click", (clickEv) => {
      clickEv.preventDefault();
      clickEv.stopPropagation();
      this.hideFloatingPill();

      if (inPdf) {
        const pdfFile = (activeLeaf.view as unknown as { file?: TFile }).file;
        if (!pdfFile) return;
        const pageNum = this.detectPdfPageFromSelection(domSel) ?? 1;
        void this.openPdfPrompt(pdfFile, pageNum, selectedText);
      } else if (activeLeaf.view instanceof MarkdownView && activeLeaf.view.file) {
        this.openPromptModal(
          {
            kind: "markdown",
            path: activeLeaf.view.file.path,
            anchorText: selectedText,
            lineNumber: cursorLine,
          },
          `${inEditor ? "Selection" : "Reading View"} · ${activeLeaf.view.file.basename}`,
          selectedText,
        );
      }
    });

    this.floatingBtn = btn;
  }

  hideFloatingPill(): void {
    if (this.floatingBtn) {
      this.floatingBtn.remove();
      this.floatingBtn = null;
    }
  }

  private getPdfFileFromTarget(el: HTMLElement): TFile | null {
    const leafEl = el.closest(".workspace-leaf");
    const pdfLeaves = this.app.workspace.getLeavesOfType("pdf");
    for (const leaf of pdfLeaves) {
      const container = (leaf as unknown as { containerEl?: HTMLElement }).containerEl;
      if (leafEl && container && container === leafEl) {
        return (leaf.view as unknown as { file?: TFile }).file ?? null;
      }
    }
    const first = pdfLeaves[0];
    return first ? ((first.view as unknown as { file?: TFile }).file ?? null) : null;
  }

  private detectPdfPageFromSelection(sel: Selection | null): number | null {
    if (!sel || sel.rangeCount === 0) return null;
    const node = sel.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    const pageEl = el?.closest("[data-page-number]");
    const raw = pageEl?.getAttribute("data-page-number");
    if (!raw) return null;
    const n = parseInt(raw, 10);
    return Number.isNaN(n) ? null : n;
  }

  private getActiveCanvasFile(): TFile | null {
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (!leaf || leaf.view.getViewType() !== "canvas") return null;
    return (leaf.view as unknown as { file?: TFile }).file ?? null;
  }

  private extractSelectedNodeIds(canvas: ObsidianCanvasInstance | undefined): string[] {
    if (!canvas?.selection) return [];
    const ids: string[] = [];
    for (const item of canvas.selection) {
      if (item && typeof item.id === "string") {
        ids.push(item.id);
      }
    }
    return ids;
  }
}

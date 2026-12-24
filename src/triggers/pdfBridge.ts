import { App, MarkdownView, Notice, Plugin, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import {
  DomBox,
  PdfBacklinkHighlight,
  PdfRect,
  domBoxToPdfRect,
  formatPdfFigureClip,
  formatPdfQuoteClip,
  formatPdfSubpathLink,
  parsePdfBacklinksFromMarkdown,
  parsePdfRect,
  pdfRectToPercentBox,
} from "../core/pdfSubpath";
import { slugifyTitle } from "../core/revision";
import { t } from "../i18n";
import { VersoStore } from "../state/store";

export interface PdfFileDescriptor {
  path: string;
  name: string;
  basename: string;
}

export interface OpenMarkdownCandidate {
  path: string;
  basename: string;
  /** Resolved vault target paths from `app.metadataCache.resolvedLinks[file.path]`. */
  resolvedLinks?: string[];
  /** Raw link and embed targets from `app.metadataCache.getFileCache(file)`. */
  cachedLinks?: string[];
  /** Live editor content as fallback before metadataCache finishes indexing fresh edits. */
  content?: string;
}

function normVaultPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
}

function decodeLinkTarget(raw: string): string {
  const stripped = raw
    .split("#")[0]
    .split("|")[0]
    .trim()
    .replace(/^<|>$/g, "");
  try {
    return normVaultPath(decodeURIComponent(stripped));
  } catch {
    return normVaultPath(stripped);
  }
}

function resolveRelativeVaultPath(baseFilePath: string, target: string): string {
  const baseParts = normVaultPath(baseFilePath).split("/");
  baseParts.pop();
  const parts = [...baseParts];
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

function linkTargetsPdf(
  rawLink: string,
  sourceNotePath: string,
  pdfPathLower: string,
  pdfNameLower: string,
  resolvedNorm: string[],
): boolean {
  const target = decodeLinkTarget(rawLink);
  if (!target) return false;

  if (target.startsWith("./") || target.startsWith("../")) {
    return resolveRelativeVaultPath(sourceNotePath, target) === pdfPathLower;
  }

  if (target === pdfPathLower) return true;

  const resolvedElsewhere = resolvedNorm.some(
    (p) => p === target || p.endsWith(`/${target}`),
  );
  if (resolvedElsewhere) return false;

  if (target.includes("/")) {
    return pdfPathLower.endsWith(`/${target}`);
  }
  return target === pdfNameLower;
}

function extractPdfLinksFromContent(content: string): string[] {
  const links: string[] = [];
  const wikiRe = /\[\[([^\]|#]+\.pdf)(?:[#|][^\]]*)?\]\]/gi;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(content)) !== null) {
    links.push(m[1]);
  }
  const mdRe = /\]\((?:<([^>]+\.pdf(?:#[^>]*)?)>|([^)#\s]+\.pdf))(?:#[^)]*)?\)/gi;
  while ((m = mdRe.exec(content)) !== null) {
    links.push(m[1] ?? m[2]);
  }
  return links;
}

function basenameMatchesPdf(noteBasename: string, pdfBaseLower: string): boolean {
  if (!pdfBaseLower) return false;
  const noteBase = noteBasename.trim().toLowerCase();
  if (noteBase === pdfBaseLower) return true;
  if (!noteBase.startsWith(pdfBaseLower)) return false;
  const rest = noteBase.slice(pdfBaseLower.length);
  return (
    /^\s*[-—–]\s+\S/.test(rest) ||
    /^[\s_-]*(notes?|reading notes?|research notes?|summary|笔记)$/i.test(rest)
  );
}

/**
 * Picks the open Markdown note associated with `pdf`, or `-1` if none matches so callers fall back
 * to creating/using a dedicated companion note instead of hijacking an unrelated open tab.
 * Priority: confirmed resolved link to `pdf` > raw cached/content link > basename/companion match.
 */
export function findAssociatedMarkdownIndex(
  pdf: PdfFileDescriptor,
  candidates: OpenMarkdownCandidate[],
): number {
  const pdfPathLower = normVaultPath(pdf.path);
  const pdfNameLower = (pdf.name || pdfPathLower.split("/").pop() || "").toLowerCase();
  const pdfBaseLower = pdf.basename.trim().toLowerCase();

  let bestIndex = -1;
  let bestScore = 0;

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    let score = 0;

    const resolvedNorm = (cand.resolvedLinks ?? []).map(normVaultPath);
    if (resolvedNorm.some((p) => p === pdfPathLower)) {
      score = 3;
    } else {
      const rawLinks = cand.cachedLinks ?? [];
      const hasCachedLink = rawLinks.some((link) =>
        linkTargetsPdf(link, cand.path, pdfPathLower, pdfNameLower, resolvedNorm),
      );
      const hasContentLink =
        !hasCachedLink &&
        Boolean(cand.content) &&
        extractPdfLinksFromContent(cand.content!).some((link) =>
          linkTargetsPdf(link, cand.path, pdfPathLower, pdfNameLower, resolvedNorm),
        );

      if (hasCachedLink || hasContentLink) {
        score = 2;
      } else if (basenameMatchesPdf(cand.basename, pdfBaseLower)) {
        score = 1;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  return bestIndex;
}

export interface PdfBridgeCallbacks {
  ensureCompanionNote: (sourcePath: string, heading: string) => Promise<string>;
  onAskAiFromPdf: (payload: {
    targetNotePath: string;
    pdfPath: string;
    page: number;
    rect?: PdfRect;
    selectedText?: string;
    clipImagePath?: string;
    insertedAnchor?: string;
  }) => void;
}

interface ActiveDragState {
  pageEl: HTMLElement;
  pageNum: number;
  pdfFile: TFile;
  startX: number;
  startY: number;
  marqueeEl: HTMLElement;
}

export class VersoPdfBridge {
  private drag: ActiveDragState | null = null;
  private cropPillEl: HTMLElement | null = null;
  private cropModeActive = false;
  private flashTimer: number | null = null;
  private pendingFlash: { pdfPath: string; page: number; rect: PdfRect } | null = null;
  private renderTimer: number | null = null;

  constructor(
    private plugin: Plugin,
    private app: App,
    private store: VersoStore,
    private callbacks: PdfBridgeCallbacks,
  ) {}

  registerAll(): void {
    // 1. Alt/Option + Drag (or Crop Mode Drag) on any PDF page to crop figures/equations
    this.plugin.registerDomEvent(document, "mousedown", (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      if (this.cropPillEl && ev.target instanceof Node && this.cropPillEl.contains(ev.target)) {
        return;
      }
      this.hideCropPill();

      const targetEl = ev.target instanceof HTMLElement ? ev.target : null;
      if (!targetEl) return;
      const pageEl = targetEl.closest<HTMLElement>(".pdfViewer .page[data-page-number], .pdf-viewer .page[data-page-number]");
      if (!pageEl) return;
      if (!ev.altKey && !this.cropModeActive) return;

      const pdfFile = this.getPdfFileForElement(pageEl);
      if (!pdfFile) return;
      const pageNum = parseInt(pageEl.getAttribute("data-page-number") || "1", 10);
      if (Number.isNaN(pageNum)) return;

      ev.preventDefault();
      ev.stopPropagation();

      // Clear any previous text selection & dismiss any existing floating bar before drawing crop marquee
      window.getSelection()?.removeAllRanges();
      document.querySelectorAll(".verso-pdf-action-bar, .verso-floating-trigger").forEach((el) => el.remove());

      const pageRect = pageEl.getBoundingClientRect();
      const startX = ev.clientX - pageRect.left;
      const startY = ev.clientY - pageRect.top;

      const marqueeEl = pageEl.createDiv({ cls: "verso-pdf-marquee" });
      marqueeEl.setCssStyles({ left: `${startX}px`, top: `${startY}px` });

      this.drag = { pageEl, pageNum, pdfFile, startX, startY, marqueeEl };
    });

    this.plugin.registerDomEvent(document, "mousemove", (ev: MouseEvent) => {
      if (!this.drag) return;
      const pageRect = this.drag.pageEl.getBoundingClientRect();
      const curX = Math.max(0, Math.min(pageRect.width, ev.clientX - pageRect.left));
      const curY = Math.max(0, Math.min(pageRect.height, ev.clientY - pageRect.top));
      const left = Math.min(this.drag.startX, curX);
      const top = Math.min(this.drag.startY, curY);
      const width = Math.abs(curX - this.drag.startX);
      const height = Math.abs(curY - this.drag.startY);

      this.drag.marqueeEl.setCssStyles({
        left: `${left}px`,
        top: `${top}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
    });

    this.plugin.registerDomEvent(document, "mouseup", (ev: MouseEvent) => {
      if (!this.drag) return;
      const active = this.drag;
      this.drag = null;
      this.cropModeActive = false;

      const pageRect = active.pageEl.getBoundingClientRect();
      const curX = Math.max(0, Math.min(pageRect.width, ev.clientX - pageRect.left));
      const curY = Math.max(0, Math.min(pageRect.height, ev.clientY - pageRect.top));
      const box: DomBox = {
        left: Math.min(active.startX, curX),
        top: Math.min(active.startY, curY),
        width: Math.abs(curX - active.startX),
        height: Math.abs(curY - active.startY),
      };

      if (box.width < 18 || box.height < 18) {
        active.marqueeEl.remove();
        return;
      }

      const pdfRect = domBoxToPdfRect(box, pageRect.width, pageRect.height);
      this.showCropActionPill(active.pdfFile, active.pageEl, active.pageNum, box, pdfRect, active.marqueeEl);
    });

    // 2. Intercept clicks on PDF links with `#page=N&rect=...` in Markdown to jump split-screen PDF & flash exact box
    this.plugin.registerDomEvent(
      document,
      "click",
      (ev: MouseEvent) => {
        const target = ev.target instanceof HTMLElement ? ev.target : null;
        if (!target) return;
        const linkEl = target.closest<HTMLElement>("a.internal-link, .cm-hmd-internal-link, .cm-underline");
        if (!linkEl) return;

        const parsed = this.extractClickedPdfLinkTarget(linkEl);
        if (!parsed) return;

        // If the target PDF is ALREADY open in a split-screen leaf, jump THAT leaf directly
        // without replacing the user's right-hand Markdown note!
        if (!ev.metaKey && !ev.ctrlKey && this.jumpOpenPdfLeaf(parsed.pdfPath, parsed.page, parsed.rect)) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }

        // Otherwise let Obsidian open the PDF normally and flash once loaded
        this.pendingFlash = parsed;
        if (this.flashTimer) window.clearTimeout(this.flashTimer);
        this.flashTimer = window.setTimeout(() => {
          void this.tryApplyPendingFlash();
        }, 320);
      },
      true,
    );

    // 3. Re-render bidirectional PDF backlink highlights whenever workspace or metadata updates
    const scheduleRefresh = () => {
      if (this.renderTimer) window.clearTimeout(this.renderTimer);
      this.renderTimer = window.setTimeout(() => {
        void this.refreshVisiblePdfHighlights();
        if (this.pendingFlash) {
          void this.tryApplyPendingFlash();
        }
      }, 260);
    };

    this.plugin.registerEvent(this.app.workspace.on("active-leaf-change", scheduleRefresh));
    this.plugin.registerEvent(this.app.workspace.on("layout-change", scheduleRefresh));
    this.plugin.registerEvent(this.app.metadataCache.on("resolved", scheduleRefresh));
    this.plugin.registerEvent(this.app.vault.on("modify", scheduleRefresh));

    // Also refresh highlights when user scrolls a PDF container (PDF.js virtualizes pages)
    this.plugin.registerDomEvent(
      document,
      "scroll",
      (ev: Event) => {
        const el = ev.target instanceof HTMLElement ? ev.target : null;
        if (el && (el.classList.contains("pdf-viewer-container") || el.closest(".pdfViewer, .pdf-viewer"))) {
          scheduleRefresh();
        }
      },
      true,
    );
  }

  toggleCropMode(): void {
    this.cropModeActive = !this.cropModeActive;
    new Notice(this.cropModeActive ? t("pdfCropModeOn") : t("pdfCropModeOff"));
  }

  /**
   * Returns an open Markdown note associated with `pdfFile` (linking to it or matching its
   * companion basename), or falls back to creating/using its dedicated companion note.
   */
  async resolveTargetMarkdownNote(pdfFile: TFile): Promise<{ path: string; leaf: WorkspaceLeaf | null }> {
    const mdLeaves = this.app.workspace.getLeavesOfType("markdown");
    const validLeaves = mdLeaves.filter(
      (l) => l.view instanceof MarkdownView && Boolean(l.view.file),
    );
    const resolvedAll = this.app.metadataCache?.resolvedLinks ?? {};
    const candidates: OpenMarkdownCandidate[] = validLeaves.map((leaf) => {
      const view = leaf.view as MarkdownView;
      const file = view.file!;
      const resolvedMap = resolvedAll[file.path];
      const cache = this.app.metadataCache?.getFileCache?.(file);
      const cachedLinks = [
        ...(cache?.links ?? []).map((item) => item.link),
        ...(cache?.embeds ?? []).map((item) => item.link),
      ];
      return {
        path: file.path,
        basename: file.basename,
        resolvedLinks: resolvedMap ? Object.keys(resolvedMap) : undefined,
        cachedLinks,
        content: typeof view.editor?.getValue === "function" ? view.editor.getValue() : undefined,
      };
    });

    const matchedIdx = findAssociatedMarkdownIndex(
      { path: pdfFile.path, name: pdfFile.name, basename: pdfFile.basename },
      candidates,
    );
    if (matchedIdx >= 0) {
      const chosen = validLeaves[matchedIdx];
      const file = (chosen.view as MarkdownView).file!;
      return { path: file.path, leaf: chosen };
    }

    const companionPath = await this.callbacks.ensureCompanionNote(
      pdfFile.path,
      `${pdfFile.basename} — Notes`,
    );
    return { path: companionPath, leaf: null };
  }

  /**
   * Clip selected PDF text straight into the split-screen Markdown note with bidirectional page+rect link.
   */
  async clipSelectionToNote(
    pdfFile: TFile,
    pageNum: number,
    selectedText: string,
    domSel: Selection | null,
    precomputedRect?: PdfRect | null,
  ): Promise<void> {
    const rect = precomputedRect ?? this.extractSelectionPdfRect(domSel, pageNum);
    window.getSelection()?.removeAllRanges();
    const snippet = formatPdfQuoteClip(selectedText, pdfFile.path, pageNum, rect ?? undefined);
    const { path: targetPath, leaf } = await this.resolveTargetMarkdownNote(pdfFile);
    await this.appendBlockToMarkdownNote(targetPath, leaf, snippet);
    new Notice(t("pdfClippedToNote", { page: pageNum, note: targetPath.split("/").pop() ?? targetPath }));
    window.setTimeout(() => void this.refreshVisiblePdfHighlights(), 300);
  }

  /**
   * Capture a PDF user-space bounding rect for the current DOM selection before a button click clears it.
   */
  extractSelectionPdfRect(sel: Selection | null, pageNum: number): PdfRect | null {
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    const selRect = range.getBoundingClientRect();
    if (selRect.width < 2 || selRect.height < 2) return null;
    const node = sel.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    const pageEl = el?.closest(`.page[data-page-number="${pageNum}"]`) as HTMLElement | null;
    if (!pageEl) return null;
    const pageRect = pageEl.getBoundingClientRect();
    const box: DomBox = {
      left: selRect.left - pageRect.left,
      top: selRect.top - pageRect.top,
      width: selRect.width,
      height: selRect.height,
    };
    return domBoxToPdfRect(box, pageRect.width, pageRect.height);
  }

  /**
   * Programmatically crop a PDF region (also usable by studio scripts / commands).
   */
  async clipFigureRegionToNote(
    pdfFile: TFile,
    pageEl: HTMLElement,
    pageNum: number,
    box: DomBox,
    pdfRect: PdfRect,
    alsoAskAi: boolean,
  ): Promise<void> {
    const clipImagePath = await this.saveCroppedCanvasPng(pdfFile, pageEl, pageNum, box);
    const { path: targetPath, leaf } = await this.resolveTargetMarkdownNote(pdfFile);
    const block = clipImagePath
      ? formatPdfFigureClip(clipImagePath, pdfFile.path, pageNum, pdfRect)
      : `*Source: ${formatPdfSubpathLink(pdfFile.path, pageNum, pdfRect)}*`;

    await this.appendBlockToMarkdownNote(targetPath, leaf, block);

    if (alsoAskAi) {
      this.callbacks.onAskAiFromPdf({
        targetNotePath: targetPath,
        pdfPath: pdfFile.path,
        page: pageNum,
        rect: pdfRect,
        clipImagePath: clipImagePath ?? undefined,
        insertedAnchor: block,
      });
    } else {
      new Notice(t("pdfFigureClipped", { page: pageNum, note: targetPath.split("/").pop() ?? targetPath }));
    }

    window.setTimeout(() => void this.refreshVisiblePdfHighlights(), 300);
  }

  dispose(): void {
    this.hideCropPill();
    if (this.drag) {
      this.drag.marqueeEl.remove();
      this.drag = null;
    }
    if (this.flashTimer) window.clearTimeout(this.flashTimer);
    if (this.renderTimer) window.clearTimeout(this.renderTimer);
  }

  private hasPdfPlusInstalled(): boolean {
    const plugins = (
      this.app as unknown as { plugins?: { enabledPlugins?: Set<string> } }
    ).plugins?.enabledPlugins;
    return Boolean(plugins && plugins.has("pdf-plus"));
  }

  private getPdfFileForElement(el: HTMLElement): TFile | null {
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

  private extractClickedPdfLinkTarget(
    linkEl: HTMLElement,
  ): { pdfPath: string; page: number; rect: PdfRect } | null {
    // 1. Direct data-href / href (Reading View & explicit anchors)
    const rawHref =
      linkEl.getAttribute("data-href") ||
      linkEl.getAttribute("href") ||
      "";
    const direct = this.parsePdfLinkString(rawHref);
    if (direct) return direct;

    // 2. Live Preview rendered link: look up the exact line in the enclosing MarkdownView
    const leafEl = linkEl.closest(".workspace-leaf");
    const mdLeaf = this.app.workspace.getLeavesOfType("markdown").find((l) => {
      const c = (l as unknown as { containerEl?: HTMLElement }).containerEl;
      return leafEl && c === leafEl;
    });
    if (!mdLeaf || !(mdLeaf.view instanceof MarkdownView)) return null;

    const editor = mdLeaf.view.editor;
    const cm = (editor as unknown as {
      cm?: { posAtDOM?: (node: Node) => number; state?: { doc: { lineAt: (pos: number) => { text: string } } } };
    }).cm;

    if (cm?.posAtDOM && cm.state) {
      try {
        const pos = cm.posAtDOM(linkEl);
        const lineText = cm.state.doc.lineAt(pos).text;
        const fromLine = this.parsePdfWikilinkInText(lineText);
        if (fromLine) return fromLine;
      } catch {
        // fall through to text match
      }
    }

    // Fallback: match alias or filename text against full note content
    const labelText = (linkEl.textContent || "").trim();
    if (!labelText) return null;
    const lines = editor.getValue().split(/\r?\n/);
    for (const line of lines) {
      if (line.includes(labelText)) {
        const parsed = this.parsePdfWikilinkInText(line);
        if (parsed) return parsed;
      }
    }
    return null;
  }

  private parsePdfLinkString(raw: string): { pdfPath: string; page: number; rect: PdfRect } | null {
    if (!raw || !raw.toLowerCase().includes(".pdf#")) return null;
    const [pdfPart, subpath] = raw.split("#");
    if (!pdfPart || !subpath) return null;
    const pageMatch = subpath.match(/(?:^|&)page=(\d+)/i);
    const rectMatch = subpath.match(/(?:^|&)rect=([0-9.,\s-]+)/i);
    if (!pageMatch || !rectMatch) return null;
    const page = parseInt(pageMatch[1], 10);
    const rect = parsePdfRect(rectMatch[1]);
    if (!rect || Number.isNaN(page) || page < 1) return null;
    return { pdfPath: pdfPart.trim(), page, rect };
  }

  private parsePdfWikilinkInText(text: string): { pdfPath: string; page: number; rect: PdfRect } | null {
    const m = text.match(/\[\[([^\]|#]+\.pdf)#([^\]|]+)(?:\|[^\]]*)?\]\]/i);
    if (!m) return null;
    return this.parsePdfLinkString(`${m[1]}#${m[2]}`);
  }

  /**
   * Jump an already-open split-screen PDF leaf directly to `page` and flash `rect`.
   * Returns true if a matching open PDF leaf was found and navigated.
   */
  jumpOpenPdfLeaf(pdfPath: string, page: number, rect: PdfRect): boolean {
    const targetLower = pdfPath.toLowerCase();
    const pdfLeaves = this.app.workspace.getLeavesOfType("pdf");
    for (const leaf of pdfLeaves) {
      const pdfFile = (leaf.view as unknown as { file?: TFile }).file;
      const containerEl = (leaf as unknown as { containerEl?: HTMLElement }).containerEl;
      if (!pdfFile || !containerEl) continue;
      const fileLower = pdfFile.path.toLowerCase();
      if (fileLower !== targetLower && !fileLower.endsWith(`/${targetLower}`)) continue;

      // Navigate via Obsidian's PDF viewer API (`child.applySubpath` / `pdfViewer.page`) + fallback scroll
      const viewerHost = leaf.view as unknown as {
        viewer?: {
          child?: {
            applySubpath?: (subpath: string) => void;
            pdfViewer?: {
              page?: number;
              pdfViewer?: {
                scrollPageIntoView?: (opts: { pageNumber: number }) => void;
                currentPageNumber?: number;
              };
            };
          };
        };
      };
      const child = viewerHost.viewer?.child;
      const pageEl = containerEl.querySelector<HTMLElement>(
        `.pdfViewer .page[data-page-number="${page}"], .pdf-viewer .page[data-page-number="${page}"]`,
      );

      if (pageEl) {
        pageEl.scrollIntoView({ behavior: "smooth", block: "start" });
      } else if (typeof child?.applySubpath === "function") {
        child.applySubpath(`#page=${page}`);
      } else if (child?.pdfViewer?.pdfViewer?.scrollPageIntoView) {
        child.pdfViewer.pdfViewer.scrollPageIntoView({ pageNumber: page });
      } else if (child?.pdfViewer && typeof child.pdfViewer.page === "number") {
        child.pdfViewer.page = page;
      }

      this.pendingFlash = { pdfPath: pdfFile.path, page, rect };
      if (this.flashTimer) window.clearTimeout(this.flashTimer);
      this.flashTimer = window.setTimeout(() => {
        void this.tryApplyPendingFlash();
      }, 360);
      return true;
    }
    return false;
  }

  private showCropActionPill(
    pdfFile: TFile,
    pageEl: HTMLElement,
    pageNum: number,
    box: DomBox,
    pdfRect: PdfRect,
    marqueeEl: HTMLElement,
  ): void {
    this.hideCropPill();
    document.querySelectorAll(".verso-pdf-action-bar, .verso-floating-trigger").forEach((el) => el.remove());
    const pageRect = pageEl.getBoundingClientRect();
    const pill = document.body.createDiv({
      cls: "verso-pdf-action-bar",
      attr: { "data-verso-bar": "crop" },
    });
    pill.setCssStyles({
      left: `${Math.min(Math.max(12, pageRect.left + box.left), window.innerWidth - 260)}px`,
      top: `${Math.min(pageRect.top + box.top + box.height + 8, window.innerHeight - 54)}px`,
    });

    const clipBtn = pill.createEl("button", {
      cls: "verso-pdf-action-btn",
      text: t("pdfBtnClipFigure"),
      attr: { type: "button" },
    });
    clipBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      marqueeEl.remove();
      this.hideCropPill();
      void this.clipFigureRegionToNote(pdfFile, pageEl, pageNum, box, pdfRect, false);
    });

    const aiBtn = pill.createEl("button", {
      cls: "verso-pdf-action-btn is-primary",
      text: t("pdfBtnAskFigure"),
      attr: { type: "button" },
    });
    aiBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      marqueeEl.remove();
      this.hideCropPill();
      void this.clipFigureRegionToNote(pdfFile, pageEl, pageNum, box, pdfRect, true);
    });

    const cancelBtn = pill.createEl("button", {
      cls: "verso-pdf-action-btn",
      text: "✕",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      marqueeEl.remove();
      this.hideCropPill();
    });

    this.cropPillEl = pill;
  }

  private hideCropPill(): void {
    if (this.cropPillEl) {
      this.cropPillEl.remove();
      this.cropPillEl = null;
    }
  }

  private async saveCroppedCanvasPng(
    pdfFile: TFile,
    pageEl: HTMLElement,
    pageNum: number,
    box: DomBox,
  ): Promise<string | null> {
    const canvas = pageEl.querySelector("canvas");
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null;

    const canvasRect = canvas.getBoundingClientRect();
    const pageRect = pageEl.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, canvasRect.width);
    const scaleY = canvas.height / Math.max(1, canvasRect.height);

    const sx = Math.max(0, Math.round((box.left - (canvasRect.left - pageRect.left)) * scaleX));
    const sy = Math.max(0, Math.round((box.top - (canvasRect.top - pageRect.top)) * scaleY));
    const sw = Math.min(canvas.width - sx, Math.max(8, Math.round(box.width * scaleX)));
    const sh = Math.min(canvas.height - sy, Math.max(8, Math.round(box.height * scaleY)));
    if (sw <= 4 || sh <= 4) return null;

    const out = createEl("canvas");
    out.width = sw;
    out.height = sh;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);

    const dataUrl = out.toDataURL("image/png");
    const base64 = dataUrl.split(",")[1];
    if (!base64) return null;
    const binStr = window.atob(base64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);

    const folder = normalizePath("attachments/verso-clips");
    if (!this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder).catch(() => undefined);
    }
    const slug = slugifyTitle(pdfFile.basename);
    const stamp = Date.now().toString(36);
    const clipPath = normalizePath(`${folder}/${slug}-p${pageNum}-${stamp}.png`);
    await this.app.vault.createBinary(clipPath, bytes.buffer);
    return clipPath;
  }

  private async appendBlockToMarkdownNote(
    targetPath: string,
    openLeaf: WorkspaceLeaf | null,
    block: string,
  ): Promise<void> {
    if (openLeaf && openLeaf.view instanceof MarkdownView) {
      const editor = openLeaf.view.editor;
      const cur = editor.getValue();
      const prefix = cur.length > 0 && !cur.endsWith("\n\n") ? (cur.endsWith("\n") ? "\n" : "\n\n") : "";
      const lastLine = editor.lastLine();
      const lastCh = editor.getLine(lastLine).length;
      editor.replaceRange(`${prefix}${block}\n`, { line: lastLine, ch: lastCh });
      const nextLast = editor.lastLine();
      editor.setCursor({ line: nextLast, ch: 0 });
      editor.scrollIntoView({ from: { line: Math.max(0, nextLast - 3), ch: 0 }, to: { line: nextLast, ch: 0 } }, true);
      return;
    }

    const abstract = this.app.vault.getAbstractFileByPath(normalizePath(targetPath));
    if (abstract instanceof TFile) {
      const cur = await this.app.vault.read(abstract);
      const prefix = cur.length > 0 && !cur.endsWith("\n\n") ? (cur.endsWith("\n") ? "\n" : "\n\n") : "";
      await this.app.vault.modify(abstract, `${cur}${prefix}${block}\n`);
    }
  }

  /**
   * Render lightweight translucent backlink highlight boxes on open PDF pages.
   * Automatically yields if PDF++ is installed to avoid duplicate highlights.
   */
  async refreshVisiblePdfHighlights(): Promise<void> {
    if (this.hasPdfPlusInstalled()) return;
    const pdfLeaves = this.app.workspace.getLeavesOfType("pdf");
    if (pdfLeaves.length === 0) return;

    for (const leaf of pdfLeaves) {
      const pdfFile = (leaf.view as unknown as { file?: TFile }).file;
      const containerEl = (leaf as unknown as { containerEl?: HTMLElement }).containerEl;
      if (!pdfFile || !containerEl) continue;

      const highlights = await this.collectBacklinksForPdf(pdfFile.path);
      const pageEls = containerEl.querySelectorAll(".pdfViewer .page[data-page-number], .pdf-viewer .page[data-page-number]");
      pageEls.forEach((node) => {
        const pageEl = node as HTMLElement;
        pageEl.querySelectorAll(".verso-pdf-backlink-box").forEach((old) => old.remove());
        const pageNum = parseInt(pageEl.getAttribute("data-page-number") || "0", 10);
        const pageHits = highlights.filter((h) => h.page === pageNum);
        if (pageHits.length === 0) return;

        const rect = pageEl.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 20) return;

        for (const hit of pageHits) {
          const pct = pdfRectToPercentBox(hit.rect, rect.width, rect.height);
          const boxEl = pageEl.createDiv({ cls: "verso-pdf-backlink-box" });
          boxEl.setCssStyles({
            left: `${pct.leftPct.toFixed(2)}%`,
            top: `${pct.topPct.toFixed(2)}%`,
            width: `${pct.widthPct.toFixed(2)}%`,
            height: `${pct.heightPct.toFixed(2)}%`,
          });
          boxEl.setAttr("title", `${t("pdfJumpBackHint")} (${hit.noteBasename})`);

          const badge = boxEl.createSpan({
            cls: "verso-pdf-backlink-badge",
            text: `↗ ${hit.noteBasename}`,
          });
          badge.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            void this.jumpToNoteLine(hit.notePath, hit.lineNumber);
          });
          boxEl.addEventListener("dblclick", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            void this.jumpToNoteLine(hit.notePath, hit.lineNumber);
          });
        }
      });
    }
  }

  private async collectBacklinksForPdf(pdfPath: string): Promise<PdfBacklinkHighlight[]> {
    const resolved = this.app.metadataCache.resolvedLinks;
    const candidateNotes = new Set<string>();
    for (const [sourcePath, links] of Object.entries(resolved)) {
      if (!sourcePath.endsWith(".md")) continue;
      if (links && Object.prototype.hasOwnProperty.call(links, pdfPath)) {
        candidateNotes.add(sourcePath);
      }
    }
    // Also check currently open Markdown leaves immediately (before metadataCache finishes debouncing)
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const f = leaf.view instanceof MarkdownView ? leaf.view.file : null;
      if (f) candidateNotes.add(f.path);
    }

    const all: PdfBacklinkHighlight[] = [];
    for (const notePath of candidateNotes) {
      const file = this.app.vault.getAbstractFileByPath(notePath);
      if (!(file instanceof TFile)) continue;
      const content = await this.app.vault.cachedRead(file);
      all.push(...parsePdfBacklinksFromMarkdown(content, notePath, pdfPath));
    }
    return all;
  }

  private async jumpToNoteLine(notePath: string, lineNumber: number): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) return;

    const existing = this.app.workspace
      .getLeavesOfType("markdown")
      .find((l) => l.view instanceof MarkdownView && l.view.file?.path === notePath);

    const leaf = existing ?? this.app.workspace.getLeaf("split");
    if (!existing) {
      await leaf.openFile(file);
    }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });

    if (leaf.view instanceof MarkdownView) {
      const editor = leaf.view.editor;
      const clampedLine = Math.max(0, Math.min(lineNumber, editor.lastLine()));
      editor.setCursor({ line: clampedLine, ch: 0 });
      editor.scrollIntoView(
        {
          from: { line: Math.max(0, clampedLine - 2), ch: 0 },
          to: { line: Math.min(editor.lastLine(), clampedLine + 2), ch: 0 },
        },
        true,
      );
      // Subtle visual flash on the active editor line
      window.setTimeout(() => {
        const lineEl = (leaf as unknown as { containerEl?: HTMLElement }).containerEl?.querySelector(
          ".cm-active.cm-line",
        );
        if (lineEl) {
          lineEl.addClass("verso-jump-flash");
          window.setTimeout(() => lineEl.removeClass("verso-jump-flash"), 1200);
        }
      }, 80);
    }
  }

  private async tryApplyPendingFlash(): Promise<void> {
    const pending = this.pendingFlash;
    if (!pending) return;
    const pdfLeaves = this.app.workspace.getLeavesOfType("pdf");
    for (const leaf of pdfLeaves) {
      const pdfFile = (leaf.view as unknown as { file?: TFile }).file;
      const containerEl = (leaf as unknown as { containerEl?: HTMLElement }).containerEl;
      if (!pdfFile || !containerEl) continue;
      if (
        pdfFile.path.toLowerCase() !== pending.pdfPath.toLowerCase() &&
        !pdfFile.path.toLowerCase().endsWith(`/${pending.pdfPath.toLowerCase()}`)
      ) {
        continue;
      }
      const pageEl = containerEl.querySelector<HTMLElement>(
        `.pdfViewer .page[data-page-number="${pending.page}"], .pdf-viewer .page[data-page-number="${pending.page}"]`,
      );
      if (!pageEl) continue;

      const r = pageEl.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) continue;

      this.pendingFlash = null;
      const pct = pdfRectToPercentBox(pending.rect, r.width, r.height);
      const flashEl = pageEl.createDiv({ cls: "verso-pdf-flash-box" });
      flashEl.setCssStyles({
        left: `${pct.leftPct.toFixed(2)}%`,
        top: `${pct.topPct.toFixed(2)}%`,
        width: `${pct.widthPct.toFixed(2)}%`,
        height: `${pct.heightPct.toFixed(2)}%`,
      });
      flashEl.scrollIntoView({ behavior: "smooth", block: "center" });
      window.setTimeout(() => flashEl.remove(), 1800);
      return;
    }
  }
}

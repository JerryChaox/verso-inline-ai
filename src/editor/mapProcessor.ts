import { EditorView, Decoration, DecorationSet } from "@codemirror/view";
import { StateEffect, StateField } from "@codemirror/state";
import { App, MarkdownView, Notice, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import {
  PositionedNode,
  VersoMapAnchor,
  inferAnchorKind,
  layoutVersoMap,
  normalizeAnchorRanges,
  pickCompanionLeaf,
  parseVersoMapSource,
} from "../core/versoMap";
import { t } from "../i18n";

const SVG_NS = "http://www.w3.org/2000/svg";

const setVersoMapHighlights = StateEffect.define<Array<[number, number]>>();
const highlightLineDeco = Decoration.line({ class: "verso-map-line-flash" });

export const versoMapHighlightExtension = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setVersoMapHighlights)) {
        const ranges = effect.value;
        if (!ranges || ranges.length === 0) return Decoration.none;
        const builder: Array<{ from: number }> = [];
        for (const [startLine, endLine] of ranges) {
          const fromL = Math.max(1, Math.min(startLine, tr.state.doc.lines));
          const toL = Math.max(fromL, Math.min(endLine, tr.state.doc.lines));
          for (let l = fromL; l <= toL; l++) {
            builder.push({ from: tr.state.doc.line(l).from });
          }
        }
        builder.sort((a, b) => a.from - b.from);
        const deduped: Array<{ from: number }> = [];
        for (const item of builder) {
          if (deduped.length === 0 || deduped[deduped.length - 1].from !== item.from) {
            deduped.push(item);
          }
        }
        return Decoration.set(deduped.map((item) => highlightLineDeco.range(item.from)));
      }
    }
    if (tr.docChanged) return decos.map(tr.changes);
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const TONE_PALETTE: Record<string, { fill: string; stroke: string; text: string; sub: string }> = {
  rose: { fill: "var(--verso-map-rose-bg)", stroke: "var(--verso-map-rose-border)", text: "var(--verso-map-text)", sub: "var(--verso-map-sub)" },
  indigo: { fill: "var(--verso-map-indigo-bg)", stroke: "var(--verso-map-indigo-border)", text: "var(--verso-map-text)", sub: "var(--verso-map-sub)" },
  emerald: { fill: "var(--verso-map-emerald-bg)", stroke: "var(--verso-map-emerald-border)", text: "var(--verso-map-text)", sub: "var(--verso-map-sub)" },
  amber: { fill: "var(--verso-map-amber-bg)", stroke: "var(--verso-map-amber-border)", text: "var(--verso-map-text)", sub: "var(--verso-map-sub)" },
  teal: { fill: "var(--verso-map-teal-bg)", stroke: "var(--verso-map-teal-border)", text: "var(--verso-map-text)", sub: "var(--verso-map-sub)" },
  slate: { fill: "var(--verso-map-slate-bg)", stroke: "var(--verso-map-slate-border)", text: "var(--verso-map-text)", sub: "var(--verso-map-sub)" },
};

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function resolveFileInVault(app: App, filePath: string, sourcePath: string): TFile | null {
  const direct = app.vault.getAbstractFileByPath(normalizePath(filePath));
  if (direct instanceof TFile) return direct;
  const resolved = app.metadataCache.getFirstLinkpathDest(filePath, sourcePath);
  if (resolved instanceof TFile) return resolved;
  const lower = filePath.toLowerCase();
  const match = app.vault.getFiles().find(
    (f) => f.path.toLowerCase() === lower || f.name.toLowerCase() === lower || f.basename.toLowerCase() === lower,
  );
  return match ?? null;
}

function getAllMainWorkspaceLeaves(app: App): WorkspaceLeaf[] {
  const leaves: WorkspaceLeaf[] = [];
  app.workspace.iterateAllLeaves((leaf) => {
    if (leaf.getRoot() === app.workspace.rootSplit) {
      leaves.push(leaf);
    }
  });
  return leaves;
}

/**
 * Keep a clean 2-pane layout: reuse a pane in another tab group as the companion,
 * otherwise split the map's pane once.
 */
async function getOrCreateCompanionRightLeaf(app: App, sourcePath: string): Promise<WorkspaceLeaf> {
  const allRootLeaves = getAllMainWorkspaceLeaves(app);

  const mapLeaf =
    allRootLeaves.find((l) => (l.view as unknown as { file?: TFile }).file?.path === sourcePath) ??
    app.workspace.getMostRecentLeaf();

  const companion = pickCompanionLeaf(allRootLeaves, mapLeaf, (l) => l.view.containerEl.isShown());
  if (companion) {
    // Brings a background tab to the front; revealLeaf would need minAppVersion 1.7.2.
    if (!companion.view.containerEl.isShown()) app.workspace.setActiveLeaf(companion, { focus: false });
    return companion;
  }

  if (mapLeaf) {
    app.workspace.setActiveLeaf(mapLeaf, { focus: false });
  }
  return app.workspace.getLeaf("split", "vertical");
}

async function scrollAndFlashPdfPage(
  targetLeaf: WorkspaceLeaf,
  pageNum: number,
  quote?: string,
): Promise<void> {
  const container = (targetLeaf as unknown as { containerEl?: HTMLElement }).containerEl;
  if (!container) return;

  // Attempt native PDF.js viewer page navigation first (works even when the PDF is already open)
  const viewAny = targetLeaf.view as unknown as {
    viewer?: { child?: { pdfViewer?: { currentPageNumber?: number; scrollPageIntoView?: (opts: { pageNumber: number }) => void } } };
  };
  const tryNativeScroll = () => {
    const pv = viewAny?.viewer?.child?.pdfViewer;
    if (!pv) return false;
    try {
      if (typeof pv.scrollPageIntoView === "function") {
        pv.scrollPageIntoView({ pageNumber: pageNum });
        return true;
      }
      if (typeof pv.currentPageNumber === "number") {
        pv.currentPageNumber = pageNum;
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  // Wait for PDF pages to mount and jump cleanly to target page
  let pageEl: HTMLElement | null = null;
  for (let i = 0; i < 20; i++) {
    tryNativeScroll();
    pageEl = container.querySelector<HTMLElement>(
      `.pdfViewer .page[data-page-number="${pageNum}"], .pdf-viewer .page[data-page-number="${pageNum}"]`,
    );
    if (pageEl) break;
    await new Promise((r) => window.setTimeout(r, 120));
  }
  if (!pageEl) return;

  // Scroll the target page into view cleanly
  pageEl.scrollIntoView({ behavior: "smooth", block: "start" });

  // Wait briefly for text layer spans on the target page so we can wrap matching lines in amber
  await new Promise((r) => window.setTimeout(r, 260));
  container.querySelectorAll(".verso-map-pdf-flash").forEach((old) => old.remove());

  const pageRect = pageEl.getBoundingClientRect();
  if (pageRect.width <= 0 || pageRect.height <= 0) return;

  let topPct = 10;
  let leftPct = 6;
  let widthPct = 88;
  let heightPct = 14;

  if (quote && quote.trim().length > 2) {
    const needle = quote.trim().toLowerCase();
    const keywords = needle.split(/\s+/).filter((w) => w.length >= 3);
    const spans = Array.from(pageEl.querySelectorAll<HTMLElement>(".textLayer span"));
    const matchedRects: DOMRect[] = [];
    for (const sp of spans) {
      const txt = (sp.textContent || "").toLowerCase();
      if (!txt.trim()) continue;
      if (txt.includes(needle) || (keywords.length >= 2 && keywords.filter((k) => txt.includes(k)).length >= Math.min(2, keywords.length))) {
        const r = sp.getBoundingClientRect();
        if (r.width > 4 && r.height > 4) matchedRects.push(r);
      }
    }
    if (matchedRects.length > 0) {
      // Cluster around the first hit vertically (within 110px) to form one clean paragraph box
      const anchorTop = matchedRects[0].top;
      const nearby = matchedRects.filter((r) => r.top >= anchorTop - 16 && r.top <= anchorTop + 120);
      const minL = Math.min(...nearby.map((r) => r.left));
      const minT = Math.min(...nearby.map((r) => r.top));
      const maxR = Math.max(...nearby.map((r) => r.right));
      const maxB = Math.max(...nearby.map((r) => r.bottom));
      leftPct = Math.max(4, ((minL - pageRect.left - 8) / pageRect.width) * 100);
      topPct = Math.max(2, ((minT - pageRect.top - 6) / pageRect.height) * 100);
      widthPct = Math.min(92, Math.max(48, ((maxR - minL + 16) / pageRect.width) * 100));
      heightPct = Math.min(36, Math.max(6, ((maxB - minT + 14) / pageRect.height) * 100));
    }
  }

  const flash = pageEl.createDiv({ cls: "verso-map-pdf-flash" });
  flash.setCssStyles({
    left: `${leftPct.toFixed(2)}%`,
    top: `${topPct.toFixed(2)}%`,
    width: `${widthPct.toFixed(2)}%`,
    height: `${heightPct.toFixed(2)}%`,
  });
  flash.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function jumpToAnchor(
  app: App,
  anchor: VersoMapAnchor,
  sourcePath: string,
): Promise<void> {
  const file = resolveFileInVault(app, anchor.file, sourcePath);
  if (!file) {
    new Notice(t("mapFileNotFound", { file: anchor.file }));
    return;
  }

  const targetLeaf = await getOrCreateCompanionRightLeaf(app, sourcePath);
  const kind = inferAnchorKind(anchor);

  if (kind === "pdf") {
    const page = anchor.page ?? 1;
    const currentFile = (targetLeaf.view as unknown as { file?: TFile }).file;
    if (currentFile?.path !== file.path) {
      await targetLeaf.openFile(file, {
        active: false,
        eState: { subpath: `#page=${page}` },
      });
    }
    await scrollAndFlashPdfPage(targetLeaf, page, anchor.quote);
    return;
  }

  await targetLeaf.openFile(file, { active: false });
  const ranges = normalizeAnchorRanges(anchor);
  if (ranges.length === 0) return;

  const firstLine = Math.max(0, ranges[0][0] - 1);
  if (targetLeaf.view instanceof MarkdownView) {
    const editor = targetLeaf.view.editor;
    editor.setCursor({ line: firstLine, ch: 0 });
    editor.scrollIntoView(
      {
        from: { line: Math.max(0, firstLine - 3), ch: 0 },
        to: { line: Math.min(editor.lastLine(), ranges[ranges.length - 1][1] + 2), ch: 0 },
      },
      true,
    );
    const cmView = (editor as unknown as { cm?: EditorView }).cm;
    if (cmView && typeof cmView.dispatch === "function") {
      cmView.dispatch({ effects: setVersoMapHighlights.of(ranges) });
    }
  }
}

export function registerVersoMapProcessor(
  app: App,
  register: (
    language: string,
    handler: (source: string, el: HTMLElement, ctx: { sourcePath: string }) => Promise<void> | void,
  ) => void,
): void {
  register("verso-map", (source, el, ctx) => {
    const parsed = parseVersoMapSource(source);
    if (!parsed.ok) {
      const errEl = el.createDiv({ cls: "verso-map-error" });
      errEl.setText(`Verso Map error: ${parsed.error}`);
      return;
    }

    const spec = parsed.spec;
    const layout = layoutVersoMap(spec);

    const card = el.createDiv({ cls: "verso-map-card" });

    // Clean compact header (no truncated subtitle clutter in 50% split pane)
    const header = card.createDiv({ cls: "verso-map-header" });
    const titleBox = header.createDiv({ cls: "verso-map-title-box" });
    titleBox.createSpan({ cls: "verso-map-badge", text: "✦ Verso Map" });
    titleBox.createSpan({ cls: "verso-map-title", text: spec.title });

    const controls = header.createDiv({ cls: "verso-map-controls" });
    let zoom = 1;
    const zoomOutBtn = controls.createEl("button", { cls: "verso-map-btn", text: "−", attr: { type: "button", title: "Zoom out" } });
    const zoomLabel = controls.createSpan({ cls: "verso-map-zoom-label", text: "Fit" });
    const zoomInBtn = controls.createEl("button", { cls: "verso-map-btn", text: "+", attr: { type: "button", title: "Zoom in" } });

    const viewport = card.createDiv({ cls: "verso-map-viewport" });
    const stage = viewport.createDiv({ cls: "verso-map-stage" });

    const markerId = `verso-arrow-${Math.random().toString(36).slice(2, 9)}`;
    const markerActiveId = `${markerId}-active`;

    const svg = createSvgEl("svg", {
      class: "verso-map-svg is-fit",
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      preserveAspectRatio: "xMidYMid meet",
    });

    const defs = createSvgEl("defs");
    const mkArrow = (id: string, color: string) => {
      const m = createSvgEl("marker", {
        id,
        viewBox: "0 0 10 10",
        refX: 8,
        refY: 5,
        markerWidth: 6,
        markerHeight: 6,
        orient: "auto-start-reverse",
      });
      m.appendChild(createSvgEl("path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: color }));
      return m;
    };
    defs.appendChild(mkArrow(markerId, "var(--verso-map-edge)"));
    defs.appendChild(mkArrow(markerActiveId, "var(--verso-map-accent)"));
    svg.appendChild(defs);

    const edgeGroup = createSvgEl("g", { class: "verso-map-edges" });
    const edgeEls: Array<{ from: string; to: string; pathEl: SVGPathElement }> = [];
    for (const edge of layout.edges) {
      const p = createSvgEl("path", {
        d: edge.path,
        class: "verso-map-edge-path",
        fill: "none",
        "stroke-width": 1.75,
        "marker-end": `url(#${markerId})`,
        ...(edge.dashed ? { "stroke-dasharray": "5 4" } : {}),
      });
      edgeGroup.appendChild(p);
      edgeEls.push({ from: edge.from, to: edge.to, pathEl: p });

      if (edge.label && edge.labelX !== undefined && edge.labelY !== undefined) {
        const lbl = createSvgEl("text", {
          x: edge.labelX,
          y: edge.labelY,
          class: "verso-map-edge-label",
          "text-anchor": edge.isSkip ? "start" : "middle",
        });
        lbl.textContent = edge.label;
        edgeGroup.appendChild(lbl);
      }
    }
    svg.appendChild(edgeGroup);

    const nodeGroup = createSvgEl("g", { class: "verso-map-nodes" });
    const nodeGroups = new Map<string, SVGGElement>();

    // Footer anchor bar showing linked Note & PDF targets for the selected node
    const anchorBar = card.createDiv({ cls: "verso-map-anchor-bar" });
    const renderAnchorBar = (node: PositionedNode | null, activeAnchorIdx = 0) => {
      anchorBar.empty();
      if (!node) {
        anchorBar.createSpan({
          cls: "verso-map-anchor-hint",
          text: t("mapHint"),
        });
        return;
      }

      anchorBar.createSpan({ cls: "verso-map-anchor-node", text: node.label });
      const anchors = node.anchors ?? [];
      if (anchors.length === 0) {
        anchorBar.createSpan({ cls: "verso-map-anchor-hint", text: t("mapNoAnchors") });
        return;
      }

      const chips = anchorBar.createDiv({ cls: "verso-map-anchor-chips" });
      anchors.forEach((anchor, idx) => {
        const kind = inferAnchorKind(anchor);
        const icon = kind === "pdf" ? "📄" : kind === "code" ? "💻" : "📝";
        const ranges = normalizeAnchorRanges(anchor);
        const loc =
          kind === "pdf"
            ? `p.${anchor.page ?? 1}`
            : ranges.length > 0
              ? ranges.map(([s, e]) => (s === e ? `L${s}` : `L${s}-${e}`)).join(", ")
              : "";
        const shortFile = anchor.file.split("/").pop() ?? anchor.file;
        const text = anchor.label ? `${icon} ${anchor.label}` : `${icon} ${shortFile}${loc ? ` · ${loc}` : ""}`;
        const chip = chips.createEl("button", {
          cls: `verso-map-anchor-chip${idx === activeAnchorIdx ? " is-primary" : ""}`,
          text,
          attr: { type: "button", title: `${anchor.file}${loc ? ` (${loc})` : ""}` },
        });
        chip.addEventListener("click", () => {
          renderAnchorBar(node, idx);
          void jumpToAnchor(app, anchor, ctx.sourcePath);
        });
      });
    };

    const selectNode = (node: PositionedNode, shouldJump: boolean) => {
      for (const [id, g] of nodeGroups.entries()) {
        g.classList.toggle("is-selected", id === node.id);
      }
      for (const e of edgeEls) {
        const active = e.from === node.id || e.to === node.id;
        e.pathEl.classList.toggle("is-active", active);
        e.pathEl.setAttribute("marker-end", `url(#${active ? markerActiveId : markerId})`);
      }
      renderAnchorBar(node, 0);
      if (shouldJump && node.anchors && node.anchors.length > 0) {
        void jumpToAnchor(app, node.anchors[0], ctx.sourcePath);
      }
    };

    for (const node of layout.nodes) {
      const palette = TONE_PALETTE[node.tone ?? "slate"] ?? TONE_PALETTE.slate;
      const g = createSvgEl("g", {
        class: `verso-map-node${(node.anchors?.length ?? 0) > 0 ? " has-anchors" : ""}`,
        transform: `translate(${node.x}, ${node.y})`,
        role: "button",
        tabindex: 0,
      });

      if (node.shape === "circle") {
        g.appendChild(
          createSvgEl("circle", {
            cx: node.width / 2,
            cy: node.height / 2,
            r: node.width / 2 - 2,
            fill: palette.fill,
            stroke: palette.stroke,
            "stroke-width": 1.6,
            class: "verso-map-node-shape",
          }),
        );
      } else if (node.shape === "trapezoid") {
        const inset = 18;
        const pts = `${inset},0 ${node.width - inset},0 ${node.width},${node.height} 0,${node.height}`;
        g.appendChild(
          createSvgEl("polygon", {
            points: pts,
            fill: palette.fill,
            stroke: palette.stroke,
            "stroke-width": 1.6,
            class: "verso-map-node-shape",
          }),
        );
      } else {
        g.appendChild(
          createSvgEl("rect", {
            x: 0,
            y: 0,
            width: node.width,
            height: node.height,
            rx: node.shape === "pill" ? node.height / 2 : 10,
            ry: node.shape === "pill" ? node.height / 2 : 10,
            fill: palette.fill,
            stroke: palette.stroke,
            "stroke-width": 1.6,
            class: "verso-map-node-shape",
          }),
        );
      }

      const titleText = createSvgEl("text", {
        x: node.width / 2,
        y: node.sublabel ? node.height / 2 - 5 : node.height / 2 + 5,
        "text-anchor": "middle",
        fill: palette.text,
        class: "verso-map-node-label",
      });
      titleText.textContent = node.label;
      g.appendChild(titleText);

      if (node.sublabel) {
        const subText = createSvgEl("text", {
          x: node.width / 2,
          y: node.height / 2 + 13,
          "text-anchor": "middle",
          fill: palette.sub,
          class: "verso-map-node-sublabel",
        });
        subText.textContent = node.sublabel;
        g.appendChild(subText);
      }

      if ((node.anchors?.length ?? 0) > 0 && node.shape !== "circle") {
        g.appendChild(
          createSvgEl("circle", {
            cx: node.width - 10,
            cy: 10,
            r: 3.5,
            class: "verso-map-anchor-dot",
          }),
        );
      }

      g.addEventListener("click", () => selectNode(node, true));
      g.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          selectNode(node, true);
        }
      });

      nodeGroup.appendChild(g);
      nodeGroups.set(node.id, g);
    }

    svg.appendChild(nodeGroup);
    stage.appendChild(svg);

    const applyZoom = (next: number) => {
      zoom = Math.max(0.7, Math.min(1.5, Math.round(next * 100) / 100));
      if (Math.abs(zoom - 1) < 0.01) {
        svg.classList.add("is-fit");
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        zoomLabel.setText("Fit");
      } else {
        svg.classList.remove("is-fit");
        svg.setAttribute("width", String(Math.round(layout.width * zoom)));
        svg.setAttribute("height", String(Math.round(layout.height * zoom)));
        zoomLabel.setText(`${Math.round(zoom * 100)}%`);
      }
    };
    zoomOutBtn.addEventListener("click", () => applyZoom(zoom - 0.15));
    zoomInBtn.addEventListener("click", () => applyZoom(zoom + 0.15));

    renderAnchorBar(null);
  });
}

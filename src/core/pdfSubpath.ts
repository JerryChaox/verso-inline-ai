export interface PdfRect {
  /** Left coordinate in PDF user-space points (bottom-left origin, PDF++ compatible). */
  x1: number;
  /** Bottom coordinate in PDF user-space points (bottom-left origin). */
  y1: number;
  /** Right coordinate in PDF user-space points. */
  x2: number;
  /** Top coordinate in PDF user-space points. */
  y2: number;
}

export interface PdfBacklinkHighlight {
  notePath: string;
  noteBasename: string;
  lineNumber: number;
  page: number;
  rect: PdfRect;
  preview: string;
}

export interface DomBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Convert a DOM pixel box (top-left origin relative to a rendered PDF page element)
 * into PDF user-space coordinates (bottom-left origin, default US Letter 612x792 pt or scaled by aspect ratio)
 * matching Obsidian PDF++ `&rect=x1,y1,x2,y2` conventions.
 */
export function domBoxToPdfRect(
  box: DomBox,
  pageWidthPx: number,
  pageHeightPx: number,
  pdfWidthPt = 612,
  pdfHeightPt?: number,
): PdfRect {
  const safeW = Math.max(1, pageWidthPx);
  const safeH = Math.max(1, pageHeightPx);
  const hPt = pdfHeightPt ?? Math.round((pdfWidthPt * safeH) / safeW);

  const leftFrac = clamp01(box.left / safeW);
  const rightFrac = clamp01((box.left + box.width) / safeW);
  const topFrac = clamp01(box.top / safeH);
  const bottomFrac = clamp01((box.top + box.height) / safeH);

  const x1 = Math.round(leftFrac * pdfWidthPt);
  const x2 = Math.round(rightFrac * pdfWidthPt);
  // PDF Y-axis increases bottom-to-top
  const y1 = Math.round((1 - bottomFrac) * hPt);
  const y2 = Math.round((1 - topFrac) * hPt);

  return {
    x1: Math.min(x1, x2),
    y1: Math.min(y1, y2),
    x2: Math.max(x1, x2),
    y2: Math.max(y1, y2),
  };
}

/**
 * Convert a PDF user-space rect back into percentage CSS coordinates (top-left origin)
 * for overlaying highlights on a rendered PDF.js page element.
 */
export function pdfRectToPercentBox(
  rect: PdfRect,
  pageWidthPx: number,
  pageHeightPx: number,
  pdfWidthPt = 612,
  pdfHeightPt?: number,
): { leftPct: number; topPct: number; widthPct: number; heightPct: number } {
  const safeW = Math.max(1, pageWidthPx);
  const safeH = Math.max(1, pageHeightPx);
  const hPt = pdfHeightPt ?? Math.round((pdfWidthPt * safeH) / safeW);

  const leftPct = clamp01(rect.x1 / pdfWidthPt) * 100;
  const rightPct = clamp01(rect.x2 / pdfWidthPt) * 100;
  const topPct = clamp01(1 - rect.y2 / hPt) * 100;
  const bottomPct = clamp01(1 - rect.y1 / hPt) * 100;

  return {
    leftPct,
    topPct,
    widthPct: Math.max(1.5, rightPct - leftPct),
    heightPct: Math.max(1.2, bottomPct - topPct),
  };
}

export function formatPdfRect(rect: PdfRect): string {
  return `${Math.round(rect.x1)},${Math.round(rect.y1)},${Math.round(rect.x2)},${Math.round(rect.y2)}`;
}

export function parsePdfRect(raw: string): PdfRect | null {
  const parts = raw.split(",").map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x1, y1, x2, y2] = parts;
  return {
    x1: Math.min(x1, x2),
    y1: Math.min(y1, y2),
    x2: Math.max(x1, x2),
    y2: Math.max(y1, y2),
  };
}

export function formatPdfSubpathLink(
  pdfPath: string,
  page: number,
  rect?: PdfRect,
  alias?: string,
): string {
  const baseName = pdfPath.split("/").pop() ?? pdfPath;
  const label = alias ?? `${baseName}, p.${page}`;
  const subpath = rect
    ? `#page=${page}&rect=${formatPdfRect(rect)}`
    : `#page=${page}`;
  return `[[${pdfPath}${subpath}|${label}]]`;
}

export function formatPdfQuoteClip(
  quoteText: string,
  pdfPath: string,
  page: number,
  rect?: PdfRect,
): string {
  const cleaned = quoteText
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line.trim()}`)
    .join("\n");
  const link = formatPdfSubpathLink(pdfPath, page, rect);
  return `${cleaned}\n> *Source: ${link}*`;
}

export function formatPdfFigureClip(
  clipImagePath: string,
  pdfPath: string,
  page: number,
  rect: PdfRect,
): string {
  const link = formatPdfSubpathLink(pdfPath, page, rect);
  return `![[${clipImagePath}]]\n*Source: ${link}*`;
}

/**
 * Scan a Markdown note for Obsidian / PDF++ links referencing `targetPdfPath`
 * with `#page=N&rect=x1,y1,x2,y2` so we can render bidirectional highlights on the PDF.
 */
export function parsePdfBacklinksFromMarkdown(
  markdown: string,
  notePath: string,
  targetPdfPath: string,
): PdfBacklinkHighlight[] {
  const targetName = targetPdfPath.split("/").pop()?.toLowerCase() ?? targetPdfPath.toLowerCase();
  const targetFull = targetPdfPath.toLowerCase();
  const noteBasename =
    notePath
      .split("/")
      .pop()
      ?.replace(/\.md$/i, "") ?? notePath;

  const results: PdfBacklinkHighlight[] = [];
  const lines = markdown.split(/\r?\n/);
  const linkRe = /\[\[([^\]|#]+)#([^\]|]+)(?:\|[^\]]*)?\]\]/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    linkRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(line)) !== null) {
      const refFile = m[1].trim().toLowerCase();
      const subpath = m[2].trim();
      const matchesTarget =
        refFile === targetFull ||
        refFile === targetName ||
        targetFull.endsWith(`/${refFile}`);
      if (!matchesTarget) continue;

      const pageMatch = subpath.match(/(?:^|&)page=(\d+)/i);
      const rectMatch = subpath.match(/(?:^|&)rect=([0-9.,\s-]+)/i);
      if (!pageMatch || !rectMatch) continue;

      const page = parseInt(pageMatch[1], 10);
      const rect = parsePdfRect(rectMatch[1]);
      if (!rect || Number.isNaN(page) || page < 1) continue;

      // Pick a short human-readable preview from this line or the quote right above it
      const prevLine = i > 0 ? lines[i - 1].replace(/^>\s*/, "").trim() : "";
      const preview = (prevLine && !prevLine.startsWith("![[") ? prevLine : line)
        .replace(/\[\[[^\]]+\]\]/g, "")
        .replace(/^[*>\-\s]+/, "")
        .trim()
        .slice(0, 72);

      results.push({
        notePath,
        noteBasename,
        lineNumber: i,
        page,
        rect,
        preview: preview || noteBasename,
      });
    }
  }
  return results;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

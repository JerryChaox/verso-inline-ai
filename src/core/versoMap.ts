export type VersoMapTone = "rose" | "indigo" | "emerald" | "amber" | "teal" | "slate";
export type VersoMapShape = "rect" | "pill" | "trapezoid" | "circle";

export interface VersoMapAnchor {
  file: string;
  lines?: [number, number];
  ranges?: Array<[number, number]>;
  page?: number;
  label?: string;
  quote?: string;
  kind?: "note" | "pdf" | "code";
}

export interface VersoMapNode {
  id: string;
  label: string;
  sublabel?: string;
  tone?: VersoMapTone;
  shape?: VersoMapShape;
  layer?: number;
  anchors?: VersoMapAnchor[];
}

export interface VersoMapEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
}

export interface VersoMapSpec {
  title: string;
  subtitle?: string;
  nodes: VersoMapNode[];
  edges: VersoMapEdge[];
}

export interface PositionedNode extends VersoMapNode {
  x: number;
  y: number;
  width: number;
  height: number;
  rank: number;
}

export interface PositionedEdge extends VersoMapEdge {
  path: string;
  labelX?: number;
  labelY?: number;
  isSkip: boolean;
}

export interface VersoMapLayout {
  width: number;
  height: number;
  nodes: PositionedNode[];
  edges: PositionedEdge[];
}

export function inferAnchorKind(anchor: VersoMapAnchor): "pdf" | "code" | "note" {
  if (anchor.kind) return anchor.kind;
  const lower = anchor.file.toLowerCase();
  if (lower.endsWith(".pdf") || typeof anchor.page === "number") return "pdf";
  if (/\.(py|ts|tsx|js|jsx|rs|go|cpp|c|h|java|sql|sh|json|yaml|yml)$/.test(lower)) return "code";
  return "note";
}

export function normalizeAnchorRanges(anchor: VersoMapAnchor): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (Array.isArray(anchor.ranges)) {
    for (const r of anchor.ranges) {
      if (Array.isArray(r) && r.length >= 2) {
        const s = Math.max(1, Math.floor(Number(r[0])));
        const e = Math.max(s, Math.floor(Number(r[1])));
        if (Number.isFinite(s) && Number.isFinite(e)) out.push([s, e]);
      }
    }
  }
  if (Array.isArray(anchor.lines) && anchor.lines.length >= 2) {
    const s = Math.max(1, Math.floor(Number(anchor.lines[0])));
    const e = Math.max(s, Math.floor(Number(anchor.lines[1])));
    if (Number.isFinite(s) && Number.isFinite(e)) out.push([s, e]);
  }
  return out;
}

export function parseVersoMapSource(source: string): { ok: true; spec: VersoMapSpec } | { ok: false; error: string } {
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty verso-map block" };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid verso-map JSON: ${msg}` };
  }

  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "verso-map root must be a JSON object" };
  }

  const obj = raw as Record<string, unknown>;
  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
  if (rawNodes.length === 0) {
    return { ok: false, error: "verso-map requires at least one node in `nodes`" };
  }

  const nodes: VersoMapNode[] = [];
  const idSet = new Set<string>();
  for (const item of rawNodes) {
    if (!item || typeof item !== "object") continue;
    const n = item as Record<string, unknown>;
    const id = typeof n.id === "string" ? n.id.trim() : "";
    const label = typeof n.label === "string" ? n.label.trim() : "";
    if (!id || !label || idSet.has(id)) continue;
    idSet.add(id);

    const anchors: VersoMapAnchor[] = [];
    if (Array.isArray(n.anchors)) {
      for (const a of n.anchors) {
        if (!a || typeof a !== "object") continue;
        const ao = a as Record<string, unknown>;
        if (typeof ao.file !== "string" || !ao.file.trim()) continue;
        const anchor: VersoMapAnchor = {
          file: ao.file.trim(),
          label: typeof ao.label === "string" ? ao.label.trim() : undefined,
          quote: typeof ao.quote === "string" ? ao.quote.trim() : undefined,
          page: typeof ao.page === "number" && ao.page >= 1 ? Math.floor(ao.page) : undefined,
          kind:
            ao.kind === "pdf" || ao.kind === "code" || ao.kind === "note"
              ? ao.kind
              : undefined,
        };
        if (Array.isArray(ao.lines) && ao.lines.length >= 2) {
          anchor.lines = [Number(ao.lines[0]), Number(ao.lines[1])];
        }
        if (Array.isArray(ao.ranges)) {
          anchor.ranges = ao.ranges
            .filter((r): r is [number, number] => Array.isArray(r) && r.length >= 2)
            .map((r) => [Number(r[0]), Number(r[1])]);
        }
        anchors.push(anchor);
      }
    }

    nodes.push({
      id,
      label,
      sublabel: typeof n.sublabel === "string" ? n.sublabel.trim() : undefined,
      tone:
        n.tone === "rose" ||
        n.tone === "indigo" ||
        n.tone === "emerald" ||
        n.tone === "amber" ||
        n.tone === "teal" ||
        n.tone === "slate"
          ? n.tone
          : "slate",
      shape:
        n.shape === "rect" || n.shape === "pill" || n.shape === "trapezoid" || n.shape === "circle"
          ? n.shape
          : "rect",
      layer: typeof n.layer === "number" && Number.isFinite(n.layer) ? Math.floor(n.layer) : undefined,
      anchors,
    });
  }

  if (nodes.length === 0) {
    return { ok: false, error: "No valid nodes found in verso-map" };
  }

  const edges: VersoMapEdge[] = [];
  const rawEdges = Array.isArray(obj.edges) ? obj.edges : [];
  for (const item of rawEdges) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const from = typeof e.from === "string" ? e.from.trim() : "";
    const to = typeof e.to === "string" ? e.to.trim() : "";
    if (!from || !to || !idSet.has(from) || !idSet.has(to)) continue;
    edges.push({
      from,
      to,
      label: typeof e.label === "string" ? e.label.trim() : undefined,
      dashed: Boolean(e.dashed),
    });
  }

  return {
    ok: true,
    spec: {
      title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Interactive Architecture Map",
      subtitle: typeof obj.subtitle === "string" ? obj.subtitle.trim() : undefined,
      nodes,
      edges,
    },
  };
}

/**
 * Deterministic layered vertical DAG layout inspired by clean architecture diagrams.
 * Supports multi-node ranks and cleanly routes skip/residual connections along the right margin.
 */
export function layoutVersoMap(spec: VersoMapSpec): VersoMapLayout {
  const rankMap = new Map<string, number>();
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();

  for (const n of spec.nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of spec.edges) {
    if (e.from === e.to) continue;
    outgoing.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  // Topological longest-path ranking (respecting explicit node.layer overrides when given)
  const queue: string[] = [];
  for (const n of spec.nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      rankMap.set(n.id, n.layer ?? 0);
      queue.push(n.id);
    }
  }
  if (queue.length === 0 && spec.nodes.length > 0) {
    rankMap.set(spec.nodes[0].id, spec.nodes[0].layer ?? 0);
    queue.push(spec.nodes[0].id);
  }

  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const curRank = rankMap.get(id) ?? 0;
    for (const next of outgoing.get(id) ?? []) {
      const targetNode = spec.nodes.find((n) => n.id === next);
      const proposed = targetNode?.layer !== undefined ? targetNode.layer : Math.max(rankMap.get(next) ?? 0, curRank + 1);
      rankMap.set(next, proposed);
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem <= 0) queue.push(next);
    }
  }

  // Assign remaining nodes (cycles or disconnected)
  let fallbackRank = 0;
  for (const n of spec.nodes) {
    if (!rankMap.has(n.id)) {
      rankMap.set(n.id, n.layer ?? fallbackRank++);
    }
  }

  const rows = new Map<number, VersoMapNode[]>();
  for (const n of spec.nodes) {
    const r = rankMap.get(n.id) ?? 0;
    if (!rows.has(r)) rows.set(r, []);
    rows.get(r)!.push(n);
  }

  const sortedRanks = [...rows.keys()].sort((a, b) => a - b);
  const padX = 48;
  const padY = 28;
  const gapX = 28;
  const gapY = 34;

  const measureNode = (n: VersoMapNode): { w: number; h: number } => {
    if (n.shape === "circle") return { w: 42, h: 42 };
    const textLen = Math.max(n.label.length, (n.sublabel?.length ?? 0) * 0.82);
    const w = Math.max(158, Math.min(260, Math.round(textLen * 8.4 + 42)));
    const h = n.sublabel ? 54 : 42;
    return { w, h };
  };

  let maxRowWidth = 360;
  const rowMetrics = new Map<number, { totalW: number; maxH: number; sizes: Array<{ w: number; h: number }> }>();
  for (const r of sortedRanks) {
    const list = rows.get(r)!;
    const sizes = list.map(measureNode);
    const totalW = sizes.reduce((acc, s) => acc + s.w, 0) + Math.max(0, list.length - 1) * gapX;
    const maxH = Math.max(...sizes.map((s) => s.h));
    rowMetrics.set(r, { totalW, maxH, sizes });
    if (totalW > maxRowWidth) maxRowWidth = totalW;
  }

  const hasSkipEdge = spec.edges.some((e) => {
    const rf = rankMap.get(e.from) ?? 0;
    const rt = rankMap.get(e.to) ?? 0;
    return Math.abs(rt - rf) > 1;
  });
  const rightSkipGutter = hasSkipEdge ? 64 : 0;
  const canvasWidth = maxRowWidth + padX * 2 + rightSkipGutter;
  const centerX = padX + maxRowWidth / 2;

  const positionedNodes: PositionedNode[] = [];
  const nodeById = new Map<string, PositionedNode>();
  let curY = padY;

  for (const r of sortedRanks) {
    const list = rows.get(r)!;
    const m = rowMetrics.get(r)!;
    let curX = centerX - m.totalW / 2;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const sz = m.sizes[i];
      const p: PositionedNode = {
        ...n,
        x: Math.round(curX),
        y: Math.round(curY + (m.maxH - sz.h) / 2),
        width: sz.w,
        height: sz.h,
        rank: r,
      };
      positionedNodes.push(p);
      nodeById.set(n.id, p);
      curX += sz.w + gapX;
    }
    curY += m.maxH + gapY;
  }

  const canvasHeight = Math.max(180, curY - gapY + padY);
  let skipIdx = 0;

  const positionedEdges: PositionedEdge[] = [];
  for (const e of spec.edges) {
    const a = nodeById.get(e.from);
    const b = nodeById.get(e.to);
    if (!a || !b) continue;

    const isSkip = Math.abs(b.rank - a.rank) > 1;
    if (isSkip) {
      const laneX = Math.round(padX + maxRowWidth + 24 + (skipIdx++ % 3) * 18);
      const startX = a.x + a.width;
      const startY = Math.round(a.y + a.height / 2);
      const endX = b.x + b.width;
      const endY = Math.round(b.y + b.height / 2);
      const r = 10;
      const dir = endY >= startY ? 1 : -1;
      const path =
        `M ${startX} ${startY} ` +
        `L ${laneX - r} ${startY} ` +
        `Q ${laneX} ${startY} ${laneX} ${startY + dir * r} ` +
        `L ${laneX} ${endY - dir * r} ` +
        `Q ${laneX} ${endY} ${laneX - r} ${endY} ` +
        `L ${endX + 4} ${endY}`;
      positionedEdges.push({
        ...e,
        path,
        labelX: laneX + 6,
        labelY: Math.round((startY + endY) / 2),
        isSkip: true,
      });
      continue;
    }

    const startX = Math.round(a.x + a.width / 2);
    const startY = a.y + a.height;
    const endX = Math.round(b.x + b.width / 2);
    const endY = b.y;
    const midY = Math.round((startY + endY) / 2);
    const path =
      Math.abs(startX - endX) < 4
        ? `M ${startX} ${startY} L ${endX} ${endY - 4}`
        : `M ${startX} ${startY} C ${startX} ${midY}, ${endX} ${midY}, ${endX} ${endY - 4}`;

    positionedEdges.push({
      ...e,
      path,
      labelX: Math.round((startX + endX) / 2),
      labelY: midY - 4,
      isSkip: false,
    });
  }

  return {
    width: Math.round(canvasWidth),
    height: Math.round(canvasHeight),
    nodes: positionedNodes,
    edges: positionedEdges,
  };
}

/**
 * The companion pane must sit in a different tab group than the map: a sibling tab of the
 * map is hidden behind it, so jumping there would scroll nothing and silently replace a tab
 * the user is not looking at. Visible panes win; `null` means "open a new split".
 */
export function pickCompanionLeaf<L extends { parent: unknown }>(
  leaves: L[],
  mapLeaf: L | null,
  isShown: (leaf: L) => boolean,
): L | null {
  const others = leaves.filter((l) => l !== mapLeaf && (!mapLeaf || l.parent !== mapLeaf.parent));
  return others.find(isShown) ?? others[0] ?? null;
}

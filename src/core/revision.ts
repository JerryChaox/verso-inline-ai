import { CanvasDocument, CanvasEdge, CanvasNode } from "../types";

/**
 * Fast, deterministic 12-char revision hash (FNV-1a 64-bit hex) that works identically
 * in browser/Electron/Node without needing async crypto APIs.
 */
export function computeRevision(content: string): string {
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < content.length; i++) {
    h1 ^= BigInt(content.charCodeAt(i));
    h1 = (h1 * prime) & mask;
  }
  return h1.toString(16).padStart(16, "0").slice(0, 12);
}

export interface NoteEditOp {
  mode?: "replace" | "append" | "prepend" | "insert_after" | "insert_before";
  targetText?: string;
  replacementText: string;
}

export interface ComputedRangeEdit {
  fromOffset: number;
  toOffset: number;
  insertText: string;
}

export function detectDominantEol(text: string): "\r\n" | "\n" {
  let crlf = 0;
  let lfOnly = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lfOnly++;
    }
  }
  return crlf > 0 && crlf >= lfOnly ? "\r\n" : "\n";
}

export function normalizeLineEndings(text: string, eol: "\r\n" | "\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

function splitsCrlfPair(content: string, from: number, to: number): boolean {
  const splitsLeading =
    content.charCodeAt(from) === 10 && from > 0 && content.charCodeAt(from - 1) === 13;
  const splitsTrailing =
    content.charCodeAt(to - 1) === 13 && to < content.length && content.charCodeAt(to) === 10;
  return splitsLeading || splitsTrailing;
}

/**
 * Finds `target` inside `content`, trying an exact verbatim match first (without splitting any
 * `\r\n` pair) and falling back to CRLF-tolerant matching mapped back to exact offsets in `content`.
 */
export function findVerbatimRange(
  content: string,
  target: string,
): { from: number; to: number } | null {
  if (!target) return null;
  let searchFrom = 0;
  while (searchFrom <= content.length - target.length) {
    const exact = content.indexOf(target, searchFrom);
    if (exact === -1) break;
    const end = exact + target.length;
    if (!splitsCrlfPair(content, exact, end)) {
      return { from: exact, to: end };
    }
    searchFrom = exact + 1;
  }
  if (!content.includes("\r\n") && !target.includes("\r\n")) {
    return null;
  }

  const normNeedle = target.replace(/\r\n/g, "\n");
  if (!normNeedle) return null;

  let normContent = "";
  const normToOrig: number[] = [];
  for (let i = 0; i < content.length; i++) {
    normToOrig.push(i);
    if (content.charCodeAt(i) === 13 && content.charCodeAt(i + 1) === 10) {
      normContent += "\n";
      i++;
    } else {
      normContent += content[i];
    }
  }
  normToOrig.push(content.length);

  const matchIdx = normContent.indexOf(normNeedle);
  if (matchIdx === -1) return null;
  return {
    from: normToOrig[matchIdx],
    to: normToOrig[matchIdx + normNeedle.length],
  };
}

/**
 * Computes a clean bottom-of-note append edit that preserves `current`'s dominant line ending,
 * ensures single blank-line separation on non-empty notes, and replaces empty/whitespace-only notes cleanly.
 */
export function computeAppendEdit(
  current: string,
  replacementText: string,
): { newContent: string; ranges: ComputedRangeEdit[] } {
  const eol = detectDominantEol(current);
  const body = normalizeLineEndings(replacementText, eol).replace(/^(?:\r?\n)+/, "");
  if (current.trim().length === 0) {
    return {
      newContent: body,
      ranges: [{ fromOffset: 0, toOffset: current.length, insertText: body }],
    };
  }
  let prefix: string;
  if (/(?:\r?\n){2}$/.test(current)) {
    prefix = "";
  } else if (/\r?\n$/.test(current)) {
    prefix = eol;
  } else {
    prefix = eol + eol;
  }
  const insertText = prefix + body;
  return {
    newContent: current + insertText,
    ranges: [{ fromOffset: current.length, toOffset: current.length, insertText }],
  };
}

/**
 * Applies a sequence of surgical text edits in memory and returns both the new content
 * and the exact offset replacements (so an open CM6 editor can apply them incrementally).
 */
export function computeTextEdits(
  original: string,
  edits: NoteEditOp[],
): { ok: true; newContent: string; ranges: ComputedRangeEdit[] } | { ok: false; error: string } {
  let content = original;
  const ranges: ComputedRangeEdit[] = [];

  for (let i = 0; i < edits.length; i++) {
    const op = edits[i];
    const mode = op.mode ?? (op.targetText ? "replace" : "append");
    const eol = detectDominantEol(content);
    const replacement = normalizeLineEndings(op.replacementText ?? "", eol);

    if (mode === "append") {
      const prefix = content.length > 0 && !/\r?\n$/.test(content) ? eol + eol : "";
      const insertText = prefix + replacement;
      ranges.push({ fromOffset: content.length, toOffset: content.length, insertText });
      content += insertText;
      continue;
    }

    if (mode === "prepend") {
      const suffix = content.length > 0 && !/\r?\n$/.test(replacement) ? eol + eol : "";
      const insertText = replacement + suffix;
      ranges.push({ fromOffset: 0, toOffset: 0, insertText });
      content = insertText + content;
      continue;
    }

    const target = op.targetText;
    if (!target) {
      return { ok: false, error: `Edit #${i + 1} with mode="${mode}" requires targetText.` };
    }

    const range = findVerbatimRange(content, target);
    if (!range) {
      return {
        ok: false,
        error: `Edit #${i + 1} could not find targetText in note: ${JSON.stringify(target.slice(0, 80))}`,
      };
    }

    if (mode === "replace") {
      ranges.push({ fromOffset: range.from, toOffset: range.to, insertText: replacement });
      content = content.slice(0, range.from) + replacement + content.slice(range.to);
    } else if (mode === "insert_after") {
      const pos = range.to;
      const insertText = /^\r?\n/.test(replacement) ? replacement : `${eol}${eol}${replacement}`;
      ranges.push({ fromOffset: pos, toOffset: pos, insertText });
      content = content.slice(0, pos) + insertText + content.slice(pos);
    } else if (mode === "insert_before") {
      const insertText = /\r?\n$/.test(replacement) ? replacement : `${replacement}${eol}${eol}`;
      ranges.push({ fromOffset: range.from, toOffset: range.from, insertText });
      content = content.slice(0, range.from) + insertText + content.slice(range.from);
    }
  }

  return { ok: true, newContent: content, ranges };
}

export interface CanvasMutationOp {
  op:
    | "add_text_node"
    | "add_file_node"
    | "add_group"
    | "update_node"
    | "remove_node"
    | "add_edge"
    | "remove_edge";
  id?: string;
  text?: string;
  file?: string;
  subpath?: string;
  label?: string;
  color?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** Optional anchor node ID to auto-position newly added nodes cleanly nearby. */
  nearNodeId?: string;
  fromNode?: string;
  toNode?: string;
  fromSide?: "top" | "right" | "bottom" | "left";
  toSide?: "top" | "right" | "bottom" | "left";
  fromEnd?: "none" | "arrow";
  toEnd?: "none" | "arrow";
}

function makeCanvasId(): string {
  return (
    Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10)
  ).slice(0, 16);
}

function findNonOverlappingPosition(
  nodes: CanvasNode[],
  anchor: CanvasNode | undefined,
  width: number,
  height: number,
): { x: number; y: number } {
  const baseX = anchor ? anchor.x + anchor.width + 80 : 0;
  let candidateY = anchor ? anchor.y : 0;
  const candidateX = baseX;

  const overlaps = (x: number, y: number): boolean =>
    nodes.some(
      (n) =>
        x < n.x + n.width + 24 &&
        x + width + 24 > n.x &&
        y < n.y + n.height + 24 &&
        y + height + 24 > n.y,
    );

  let guard = 0;
  while (overlaps(candidateX, candidateY) && guard < 40) {
    candidateY += height + 40;
    guard++;
  }
  return { x: Math.round(candidateX), y: Math.round(candidateY) };
}

export function applyCanvasMutations(
  doc: CanvasDocument,
  ops: CanvasMutationOp[],
  defaultAnchorIds?: string[],
): { doc: CanvasDocument; createdIds: string[] } {
  const nodes: CanvasNode[] = doc.nodes.map((n) => ({ ...n }));
  const edges: CanvasEdge[] = doc.edges.map((e) => ({ ...e }));
  const createdIds: string[] = [];

  const defaultAnchor =
    defaultAnchorIds && defaultAnchorIds.length > 0
      ? nodes.find((n) => defaultAnchorIds.includes(n.id))
      : nodes[nodes.length - 1];

  for (const item of ops) {
    if (item.op === "add_text_node") {
      const id = item.id || makeCanvasId();
      const width = item.width ?? 360;
      const height = item.height ?? 220;
      const anchor = item.nearNodeId
        ? nodes.find((n) => n.id === item.nearNodeId) ?? defaultAnchor
        : defaultAnchor;
      const pos =
        item.x !== undefined && item.y !== undefined
          ? { x: item.x, y: item.y }
          : findNonOverlappingPosition(nodes, anchor, width, height);
      nodes.push({
        id,
        type: "text",
        text: item.text ?? "",
        x: pos.x,
        y: pos.y,
        width,
        height,
        ...(item.color ? { color: item.color } : {}),
      });
      createdIds.push(id);
    } else if (item.op === "add_file_node") {
      const id = item.id || makeCanvasId();
      const width = item.width ?? 380;
      const height = item.height ?? 280;
      const anchor = item.nearNodeId
        ? nodes.find((n) => n.id === item.nearNodeId) ?? defaultAnchor
        : defaultAnchor;
      const pos =
        item.x !== undefined && item.y !== undefined
          ? { x: item.x, y: item.y }
          : findNonOverlappingPosition(nodes, anchor, width, height);
      nodes.push({
        id,
        type: "file",
        file: item.file ?? "",
        ...(item.subpath ? { subpath: item.subpath } : {}),
        x: pos.x,
        y: pos.y,
        width,
        height,
        ...(item.color ? { color: item.color } : {}),
      });
      createdIds.push(id);
    } else if (item.op === "add_group") {
      const id = item.id || makeCanvasId();
      const width = item.width ?? 520;
      const height = item.height ?? 360;
      const anchor = item.nearNodeId
        ? nodes.find((n) => n.id === item.nearNodeId) ?? defaultAnchor
        : defaultAnchor;
      const pos =
        item.x !== undefined && item.y !== undefined
          ? { x: item.x, y: item.y }
          : findNonOverlappingPosition(nodes, anchor, width, height);
      nodes.push({
        id,
        type: "group",
        label: item.label ?? "Group",
        x: pos.x,
        y: pos.y,
        width,
        height,
        ...(item.color ? { color: item.color } : {}),
      });
      createdIds.push(id);
    } else if (item.op === "update_node" && item.id) {
      const node = nodes.find((n) => n.id === item.id);
      if (node) {
        if (item.text !== undefined) node.text = item.text;
        if (item.label !== undefined) node.label = item.label;
        if (item.color !== undefined) node.color = item.color;
        if (item.x !== undefined) node.x = item.x;
        if (item.y !== undefined) node.y = item.y;
        if (item.width !== undefined) node.width = item.width;
        if (item.height !== undefined) node.height = item.height;
      }
    } else if (item.op === "remove_node" && item.id) {
      const idx = nodes.findIndex((n) => n.id === item.id);
      if (idx >= 0) nodes.splice(idx, 1);
      for (let i = edges.length - 1; i >= 0; i--) {
        if (edges[i].fromNode === item.id || edges[i].toNode === item.id) {
          edges.splice(i, 1);
        }
      }
    } else if (item.op === "add_edge" && item.fromNode && item.toNode) {
      const id = item.id || makeCanvasId();
      edges.push({
        id,
        fromNode: item.fromNode,
        toNode: item.toNode,
        fromSide: item.fromSide ?? "right",
        toSide: item.toSide ?? "left",
        fromEnd: item.fromEnd ?? "none",
        toEnd: item.toEnd ?? "arrow",
        ...(item.color ? { color: item.color } : {}),
        ...(item.label ? { label: item.label } : {}),
      });
      createdIds.push(id);
    } else if (item.op === "remove_edge" && item.id) {
      const idx = edges.findIndex((e) => e.id === item.id);
      if (idx >= 0) edges.splice(idx, 1);
    }
  }

  // Ensure groups always render behind content nodes in Obsidian Canvas z-order
  const orderedNodes = [
    ...nodes.filter((n) => n.type === "group"),
    ...nodes.filter((n) => n.type !== "group"),
  ];

  return { doc: { nodes: orderedNodes, edges }, createdIds };
}

export function slugifyTitle(title: string): string {
  const clean = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const stamp = Date.now().toString(36);
  return `${clean || "artifact"}-${stamp}`;
}

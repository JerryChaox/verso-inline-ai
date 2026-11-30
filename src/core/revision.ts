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
    const replacement = op.replacementText ?? "";

    if (mode === "append") {
      const prefix = content.length > 0 && !content.endsWith("\n") ? "\n\n" : "";
      const insertText = prefix + replacement;
      ranges.push({ fromOffset: content.length, toOffset: content.length, insertText });
      content += insertText;
      continue;
    }

    if (mode === "prepend") {
      const suffix = content.length > 0 && !replacement.endsWith("\n") ? "\n\n" : "";
      const insertText = replacement + suffix;
      ranges.push({ fromOffset: 0, toOffset: 0, insertText });
      content = insertText + content;
      continue;
    }

    const target = op.targetText;
    if (!target) {
      return { ok: false, error: `Edit #${i + 1} with mode="${mode}" requires targetText.` };
    }

    const idx = content.indexOf(target);
    if (idx === -1) {
      return {
        ok: false,
        error: `Edit #${i + 1} could not find targetText in note: ${JSON.stringify(target.slice(0, 80))}`,
      };
    }

    if (mode === "replace") {
      ranges.push({ fromOffset: idx, toOffset: idx + target.length, insertText: replacement });
      content = content.slice(0, idx) + replacement + content.slice(idx + target.length);
    } else if (mode === "insert_after") {
      const pos = idx + target.length;
      const insertText = replacement.startsWith("\n") ? replacement : `\n\n${replacement}`;
      ranges.push({ fromOffset: pos, toOffset: pos, insertText });
      content = content.slice(0, pos) + insertText + content.slice(pos);
    } else if (mode === "insert_before") {
      const insertText = replacement.endsWith("\n") ? replacement : `${replacement}\n\n`;
      ranges.push({ fromOffset: idx, toOffset: idx, insertText });
      content = content.slice(0, idx) + insertText + content.slice(idx);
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

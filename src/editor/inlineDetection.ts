import { CommentThread } from "../types";
export interface InlineDirectiveMatch {
  from: number;
  to: number;
  rawText: string;
  instruction: string;
}

const EXCLUDED_SYNTAX_PATTERN =
  /code|frontmatter|math|formatting-code|hmd-codeblock|inline-code|url|link/i;

export function isExcludedSyntaxNodeName(nodeName: string): boolean {
  return EXCLUDED_SYNTAX_PATTERN.test(nodeName);
}

/**
 * Pure, testable parser for detecting an active inline `@...` directive on a single line.
 * Triggers at line start or immediately after whitespace (never inside emails like user@example.com),
 * supporting both "@ instruction" and "@中文指令" without requiring a trailing space.
 */
export function findInlineDirectiveInLine(
  lineText: string,
  lineFrom: number,
  cursorOffset: number,
  triggerPrefix: string,
): InlineDirectiveMatch | null {
  const token = (triggerPrefix || "@").trim() || "@";
  if (cursorOffset < lineFrom || cursorOffset > lineFrom + lineText.length) {
    return null;
  }

  const relCursor = cursorOffset - lineFrom;
  let searchFrom = relCursor;

  while (searchFrom >= 0) {
    const idx = lineText.lastIndexOf(token, searchFrom);
    if (idx === -1) return null;

    // Must be at line start or preceded by whitespace (blocks user@example.com)
    const precededOk = idx === 0 || /\s/.test(lineText[idx - 1]);
    if (precededOk) {
      const from = lineFrom + idx;
      const to = lineFrom + lineText.length;
      const rawText = lineText.slice(idx);
      const instruction = rawText.slice(token.length).trim();
      return { from, to, rawText, instruction };
    }

    searchFrom = idx - 1;
  }

  return null;
}

export type ThreadDecorationKind = "working" | "awaiting" | "error";

const KIND_PRIORITY: Record<ThreadDecorationKind, number> = { working: 0, awaiting: 1, error: 2 };

function threadDecorationKind(thread: CommentThread): ThreadDecorationKind | null {
  if (thread.status === "working") return "working";
  if (thread.status === "awaiting_human") return "awaiting";
  if (thread.status === "open" && thread.lastError) return "error";
  return null;
}

/**
 * Picks which threads get an inline decoration. Only threads that actually render claim
 * their anchor, live runs win over stale failures, and newer threads win ties, so a retry
 * on a line that failed before still shows its working pill.
 */
export function selectThreadDecorations(
  threads: CommentThread[],
  fullText: string,
  claimed: Array<{ from: number; to: number }>,
): Array<{ thread: CommentThread; kind: ThreadDecorationKind; from: number; to: number }> {
  const candidates = threads
    .map((thread) => ({ thread, kind: threadDecorationKind(thread) }))
    .filter((c): c is { thread: CommentThread; kind: ThreadDecorationKind } =>
      Boolean(c.kind && c.thread.target.anchorText),
    )
    .sort(
      (a, b) =>
        KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || b.thread.createdAt - a.thread.createdAt,
    );

  const taken = [...claimed];
  const picked = [];
  for (const { thread, kind } of candidates) {
    const anchor = thread.target.anchorText!;
    const from = fullText.indexOf(anchor);
    if (from === -1) continue;
    const to = from + anchor.length;
    if (taken.some((r) => from < r.to && to > r.from)) continue;
    taken.push({ from, to });
    picked.push({ thread, kind, from, to });
  }
  return picked;
}

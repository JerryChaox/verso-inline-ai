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

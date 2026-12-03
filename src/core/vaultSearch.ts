/**
 * Pure vault-search tokenization & scoring helpers (zero Obsidian runtime dependency for unit testing).
 */

/**
 * Normalize a vault search query into lowercase tokens, splitting whitespace and punctuation
 * like `/`, `-`, `–`, `—` so "Sender-Receiver" matches "Sender/Receiver" and "Sender–Receiver".
 */
export function tokenizeVaultQuery(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[\s/\\–—\-_,，。；;:：()（）[\]【】]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1);
  return Array.from(new Set(raw));
}

export function scoreVaultPathAndMetadata(options: {
  terms: string[];
  path: string;
  basename: string;
  headings?: string[];
  tags?: string[];
  vaultName?: string;
}): number {
  const { terms, path, basename, headings = [], tags = [], vaultName = "" } = options;
  const pathLower = path.toLowerCase();
  const titleLower = basename.toLowerCase();
  const headingLower = headings.join(" ").toLowerCase();
  const tagLower = tags.join(" ").toLowerCase();
  const vaultLower = vaultName.toLowerCase();

  let score = 0;
  for (const term of terms) {
    if (titleLower.includes(term)) score += 6;
    else if (pathLower.includes(term)) score += 5;
    if (headingLower.includes(term)) score += 3;
    if (tagLower.includes(term)) score += 3;
    if (vaultLower && vaultLower.includes(term) && terms.length === 1) {
      // User searched specifically for the vault's own name: treat every file in the vault as a weak match
      score += 1;
    }
  }
  return score;
}

import { App, MarkdownView, TFile, loadPdfJs, normalizePath } from "obsidian";
import { PdfDocumentLike, PdfReadOptions, PdfTextView, readPdfText } from "./pdfText";
import { ComputedRangeEdit } from "./revision";
import { scoreVaultPathAndMetadata, tokenizeVaultQuery } from "./vaultSearch";

export interface VaultSearchHit {
  path: string;
  basename: string;
  extension?: string;
  headings: string[];
  tags: string[];
  snippet: string;
}

export interface FileContextInfo {
  path: string;
  extension: string;
  size: number;
  isText: boolean;
  content?: string;
  pdf?: PdfTextView;
  pdfError?: string;
}

interface PdfJsLib {
  getDocument(src: { data: Uint8Array }): { promise: Promise<PdfDocumentLike>; destroy(): Promise<void> };
}

export interface VaultBridge {
  getVaultName?(): string;
  listTopLevelFolders?(): string[];
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, content: string): Promise<void>;
  applyNoteRangeEdits(path: string, ranges: ComputedRangeEdit[], fallbackContent: string): Promise<void>;
  searchVault(query: string, limit: number): Promise<VaultSearchHit[]>;
  getFileContext(path: string, pdf?: PdfReadOptions): Promise<FileContextInfo | null>;
  refreshCanvasIfOpen(path: string): Promise<void>;
}

const TEXT_EXTENSIONS = new Set([
  "md",
  "txt",
  "canvas",
  "json",
  "html",
  "htm",
  "svg",
  "css",
  "js",
  "ts",
  "py",
  "yaml",
  "yml",
  "csv",
]);

export class ObsidianVaultBridge implements VaultBridge {
  constructor(private app: App) {}

  getVaultName(): string {
    return this.app.vault.getName();
  }

  listTopLevelFolders(): string[] {
    const folders = new Set<string>();
    for (const file of this.app.vault.getFiles()) {
      const idx = file.path.indexOf("/");
      if (idx > 0) {
        const top = file.path.slice(0, idx);
        if (!top.startsWith(".")) folders.add(top);
      }
    }
    return Array.from(folders).sort().slice(0, 30);
  }

  private async ensureParentFolders(path: string): Promise<void> {
    const normalized = normalizePath(path);
    const parts = normalized.split("/");
    parts.pop();
    let current = "";
    for (const part of parts) {
      if (!part) continue;
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private getOpenMarkdownView(path: string): MarkdownView | null {
    const normalized = normalizePath(path);
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file && normalizePath(view.file.path) === normalized) {
        return view;
      }
    }
    return null;
  }

  async readFile(path: string): Promise<string | null> {
    const normalized = normalizePath(path);
    const openView = this.getOpenMarkdownView(normalized);
    if (openView) {
      return openView.editor.getValue();
    }
    const file = this.app.vault.getAbstractFileByPath(normalized);
    if (!(file instanceof TFile)) return null;
    return this.app.vault.read(file);
  }

  async writeFile(path: string, content: string): Promise<void> {
    const normalized = normalizePath(path);
    const existing = this.app.vault.getAbstractFileByPath(normalized);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
      return;
    }
    await this.ensureParentFolders(normalized);
    await this.app.vault.create(normalized, content);
  }

  /**
   * Preserves cursor & native Cmd+Z undo stack when the note is currently open in a MarkdownView!
   */
  async applyNoteRangeEdits(
    path: string,
    ranges: ComputedRangeEdit[],
    fallbackContent: string,
  ): Promise<void> {
    const normalized = normalizePath(path);
    const openView = this.getOpenMarkdownView(normalized);
    if (openView && ranges.length > 0) {
      const editor = openView.editor;
      for (const r of ranges) {
        const from = editor.offsetToPos(r.fromOffset);
        const to = editor.offsetToPos(r.toOffset);
        editor.replaceRange(r.insertText, from, to);
      }
      return;
    }
    await this.writeFile(normalized, fallbackContent);
  }

  async searchVault(query: string, limit: number): Promise<VaultSearchHit[]> {
    const terms = tokenizeVaultQuery(query);
    if (terms.length === 0) return [];

    const vaultName = this.getVaultName();
    const allFiles = this.app.vault.getFiles();
    const scored: Array<{ score: number; hit: VaultSearchHit }> = [];

    for (const file of allFiles) {
      const ext = file.extension.toLowerCase();
      if (ext !== "md" && ext !== "pdf" && ext !== "canvas" && ext !== "txt") {
        continue;
      }

      if (ext === "md") {
        const cache = this.app.metadataCache.getFileCache(file);
        const headings = (cache?.headings ?? []).map((h) => h.heading);
        const tags = (cache?.tags ?? []).map((t) => t.tag);

        let score = scoreVaultPathAndMetadata({
          terms,
          path: file.path,
          basename: file.basename,
          headings,
          tags,
          vaultName,
        });

        const content = await this.app.vault.cachedRead(file);
        const contentLower = content.toLowerCase();
        let firstMatchPos = -1;
        for (const term of terms) {
          const idx = contentLower.indexOf(term);
          if (idx !== -1) {
            score += 2;
            if (firstMatchPos === -1 || idx < firstMatchPos) firstMatchPos = idx;
          }
        }

        if (score > 0) {
          const start = Math.max(0, firstMatchPos - 100);
          const snippet = content
            .slice(start, start + 360)
            .replace(/\s+/g, " ")
            .trim();
          scored.push({
            score,
            hit: {
              path: file.path,
              basename: file.basename,
              extension: ext,
              headings: headings.slice(0, 8),
              tags: tags.slice(0, 8),
              snippet,
            },
          });
        }
      } else {
        // Index PDF, Canvas, and TXT files by folder path & filename without slow binary reads
        const score = scoreVaultPathAndMetadata({
          terms,
          path: file.path,
          basename: file.basename,
          vaultName,
        });
        if (score > 0) {
          scored.push({
            score,
            hit: {
              path: file.path,
              basename: file.basename,
              extension: ext,
              headings: [],
              tags: [],
              snippet: `[${ext.toUpperCase()} file: ${file.path}]`,
            },
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, Math.min(limit, 20))).map((s) => s.hit);
  }

  async getFileContext(path: string, pdf: PdfReadOptions = {}): Promise<FileContextInfo | null> {
    const normalized = normalizePath(path);
    const file = this.app.vault.getAbstractFileByPath(normalized);
    if (!(file instanceof TFile)) return null;
    const ext = file.extension.toLowerCase();
    const isText = TEXT_EXTENSIONS.has(ext);
    const content = isText ? await this.app.vault.cachedRead(file) : undefined;
    const info: FileContextInfo = {
      path: file.path,
      extension: ext,
      size: file.stat.size,
      isText,
      content: content?.slice(0, 24000),
    };
    if (ext === "pdf") {
      try {
        info.pdf = await readPdfText(async () => {
          const pdfjs = (await loadPdfJs()) as PdfJsLib;
          const data = new Uint8Array(await this.app.vault.readBinary(file));
          const task = pdfjs.getDocument({ data });
          try {
            return await task.promise;
          } catch (err) {
            // An encrypted or corrupt file rejects before a document exists; free the loading task's worker.
            await task.destroy().catch(() => undefined);
            throw err;
          }
        }, pdf);
      } catch (err) {
        const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        info.pdfError = `Could not extract PDF text: ${reason}`;
      }
    }
    return info;
  }

  async refreshCanvasIfOpen(path: string): Promise<void> {
    const normalized = normalizePath(path);
    const leaves = this.app.workspace.getLeavesOfType("canvas");
    for (const leaf of leaves) {
      const view = leaf.view as unknown as {
        file?: TFile;
        canvas?: { setData?: (data: unknown) => void; requestFrame?: () => void };
      };
      if (view.file && normalizePath(view.file.path) === normalized && view.canvas?.setData) {
        const raw = await this.app.vault.read(view.file);
        try {
          const parsed: unknown = JSON.parse(raw);
          view.canvas.setData(parsed);
          view.canvas.requestFrame?.();
        } catch {
          // Ignore parse race; Obsidian file watcher will catch up.
        }
      }
    }
  }
}

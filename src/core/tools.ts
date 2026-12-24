import { VersoStore } from "../state/store";
import { CanvasDocument, ToolCallResult, ToolDefinition } from "../types";
import { buildReviewPrompt } from "./prompt";
import {
  CanvasMutationOp,
  NoteEditOp,
  applyCanvasMutations,
  computeAppendEdit,
  computeRevision,
  computeTextEdits,
  detectDominantEol,
  findVerbatimRange,
  normalizeLineEndings,
  slugifyTitle,
} from "./revision";
import { PdfReadOptions } from "./pdfText";
import { VaultBridge } from "./vaultBridge";

export const VERSO_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "verso_read_note",
    description:
      "Read a Markdown note's full content, current revision hash, unresolved human comment threads, awaiting-human threads, and pending suggestions. Always call this before editing.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the Markdown note." },
      },
      required: ["path"],
    },
  },
  {
    name: "verso_get_style",
    description:
      "Load the user's durable writing style, tone, and formatting preferences from the vault style note before editing prose.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "verso_record_style",
    description:
      "Persist a durable writing style or formatting preference discovered from user feedback into the vault style note.",
    inputSchema: {
      type: "object",
      properties: {
        rule: { type: "string", description: "Concise style rule to remember across sessions." },
        category: {
          type: "string",
          description: "Optional category such as Tone, Structure, Visuals, or Citations.",
        },
      },
      required: ["rule"],
    },
  },
  {
    name: "verso_edit_note",
    description:
      "Apply one or more surgical edits to a Markdown note with optimistic revision locking. Never blind-overwrite: pass expectedRevision from verso_read_note.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the note." },
        expectedRevision: {
          type: "string",
          description: "The revision hash returned by the latest verso_read_note call.",
        },
        edits: {
          type: "array",
          description: "Ordered list of surgical edits to apply.",
          items: {
            type: "object",
            properties: {
              mode: {
                type: "string",
                enum: ["replace", "append", "prepend", "insert_after", "insert_before"],
              },
              targetText: {
                type: "string",
                description: "Exact text anchor in the note (required for replace/insert_after/insert_before).",
              },
              replacementText: {
                type: "string",
                description: "New text to write.",
              },
            },
            required: ["replacementText"],
          },
        },
      },
      required: ["path", "expectedRevision", "edits"],
    },
  },
  {
    name: "verso_propose_suggestion",
    description:
      'Propose a reviewable inline suggestion (Accept / Reject diff widget) in a Markdown note without immediately overwriting the prose. Use mode="append" when appending a verso-map or new section at the bottom of a note (no targetText needed).',
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the note." },
        expectedRevision: {
          type: "string",
          description: "Revision hash from the latest verso_read_note call.",
        },
        mode: {
          type: "string",
          enum: ["replace", "append"],
          description:
            'Use "replace" (default) to replace targetText, or "append" to append replacementText at the bottom of the note (recommended for verso-map or new sections; targetText is optional).',
        },
        targetText: {
          type: "string",
          description:
            'Required when mode is "replace" (default). Exact text in the note to replace: only the inline \'@ ...\' directive line, or only the text the user asked to change. Never include surrounding paragraphs. Omit when mode is "append".',
        },
        replacementText: {
          type: "string",
          description:
            "Proposed markdown for targetText alone in replace mode (never repeat unchanged neighboring text), or the new block to append at the bottom in append mode.",
        },
        commentId: { type: "string", description: "Optional comment ID this suggestion addresses." },
        rationale: { type: "string", description: "Short one-sentence rationale shown on the diff card." },
      },
      required: ["path", "expectedRevision", "replacementText"],
    },
  },
  {
    name: "verso_review_suggestion",
    description: "Accept or reject an existing pending suggestion by its ID.",
    inputSchema: {
      type: "object",
      properties: {
        suggestionId: { type: "string" },
        decision: { type: "string", enum: ["accept", "reject"] },
      },
      required: ["suggestionId", "decision"],
    },
  },
  {
    name: "verso_reply_comment",
    description:
      "Reply to a comment thread as the AI collaborator. Set resolve=true when the task is completed; set resolve=false when answering a question or asking one specific clarifying question.",
    inputSchema: {
      type: "object",
      properties: {
        commentId: { type: "string" },
        message: { type: "string", description: "Short, clear reply to the user." },
        resolve: { type: "boolean", description: "True if resolved; false if awaiting human input." },
      },
      required: ["commentId", "message", "resolve"],
    },
  },
  {
    name: "verso_create_artifact",
    description:
      "Create a self-contained interactive HTML/SVG visual diagram or widget as a Verso Artifact, and optionally embed it into a note directly or as a suggestion.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short descriptive diagram title." },
        html: {
          type: "string",
          description: "Complete self-contained HTML/SVG markup with clean inline CSS.",
        },
        notePath: {
          type: "string",
          description: "Optional note path where the verso-artifact block should be embedded.",
        },
        expectedRevision: {
          type: "string",
          description: "Required when notePath is provided.",
        },
        replaceTargetText: {
          type: "string",
          description: "Exact text in notePath to replace with the embedded artifact block (e.g. inline '@ ...' directive).",
        },
        embedDirectly: {
          type: "boolean",
          description: "If true, embeds directly into the note; if false, creates a suggestion.",
        },
        commentId: { type: "string" },
      },
      required: ["title", "html"],
    },
  },
  {
    name: "verso_search_vault",
    description:
      "Search across the user's Obsidian vault (Markdown notes, folder paths, and PDF/Canvas filenames) by folder/path, title, headings, tags, and content snippets to ground research and citations.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or topic to search." },
        limit: { type: "number", description: "Max results (default 8, max 20)." },
      },
      required: ["query"],
    },
  },
  {
    name: "verso_read_file_context",
    description:
      "Read a vault file: text files (markdown, json, code) in full, and the extracted text of local PDFs. For a PDF, a call with only path returns pageCount, the first 2 pages and a per-page index (first line + numbered section headings) so you can pick the page; query finds a section number or phrase (e.g. \"4.2\" or \"Core Finding\") and returns the matching pages with highlighted snippets; page/pageEnd read specific pages (up to 5 per call). Prefer this over searching the web when the paper is in the vault. Other binary files return metadata only.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative file path (e.g. from verso_search_vault)." },
        page: { type: "number", description: "PDF only: 1-based page to read." },
        pageEnd: { type: "number", description: "PDF only: last page to read with page (at most 5 pages per call)." },
        query: {
          type: "string",
          description:
            "PDF only: case-insensitive section number, heading or phrase to find across pages. With page/pageEnd, searches only those pages and centers long pages on the match.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "verso_canvas_read",
    description:
      "Read an Obsidian .canvas file (nodes, edges, revision, enriched snippets for file nodes, and unresolved comments).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative .canvas path." },
        selectedNodeIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional node IDs currently selected by the user.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "verso_canvas_mutate",
    description:
      "Mutate an Obsidian .canvas file by adding/updating/removing text nodes, file nodes, groups, and edges with optimistic revision checking and automatic non-overlapping layout.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative .canvas path." },
        expectedRevision: {
          type: "string",
          description: "Revision hash from the latest verso_canvas_read call.",
        },
        anchorNodeIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional anchor node IDs near which new nodes should be placed.",
        },
        ops: {
          type: "array",
          description: "List of canvas mutation operations.",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: [
                  "add_text_node",
                  "add_file_node",
                  "add_group",
                  "update_node",
                  "remove_node",
                  "add_edge",
                  "remove_edge",
                ],
              },
              id: { type: "string" },
              text: { type: "string" },
              file: { type: "string" },
              subpath: { type: "string" },
              label: { type: "string" },
              color: { type: "string" },
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number" },
              height: { type: "number" },
              nearNodeId: { type: "string" },
              fromNode: { type: "string" },
              toNode: { type: "string" },
              fromSide: { type: "string", enum: ["top", "right", "bottom", "left"] },
              toSide: { type: "string", enum: ["top", "right", "bottom", "left"] },
              fromEnd: { type: "string", enum: ["none", "arrow"] },
              toEnd: { type: "string", enum: ["none", "arrow"] },
            },
            required: ["op"],
          },
        },
      },
      required: ["path", "expectedRevision", "ops"],
    },
  },
  {
    name: "verso_wait_for_tasks",
    description:
      "For external MCP agents: block until the user triggers a new inline @, Canvas, PDF, or File Explorer task in Obsidian, returning the ready-to-execute [verso review] prompt(s).",
    inputSchema: {
      type: "object",
      properties: {
        timeoutSeconds: {
          type: "number",
          description: "How long to wait before returning an empty poll (default 30, max 120).",
        },
      },
    },
  },
];

export const VERSO_CLOUD_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "arxiv_search",
    description:
      "Search preprints and Verso Scholar Index peer-reviewed papers across all disciplines via Verso Cloud and return verified titles, authors, dates, abstracts, and canonical URLs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or paper title to search." },
        maxResults: { type: "number", description: "Number of results (1-10, default 5)." },
      },
      required: ["query"],
    },
  },
  {
    name: "academic_search",
    description:
      "Search Verso Scholar Index (250M+ peer-reviewed papers across Economics, Management, Finance, Social Sciences, Medicine, CS, Physics, and more) and return verified titles, authors, journals, years, citation counts, DOIs, and abstracts. For a known paper's DOI, authors, journal, year or other metadata, call this first instead of fetching web pages one by one.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, author, or paper title." },
        maxResults: { type: "number", description: "Number of results (1-10, default 5)." },
        fromYear: { type: "number", description: "Optional earliest publication year (e.g. 2018)." },
        sort: {
          type: "string",
          enum: ["relevance", "cited_by_count"],
          description: "Sort order (default 'relevance').",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "web_search",
    description:
      "Search the live web via Verso Cloud Search and return a grounded summary with cited source URLs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Web search query." },
        maxResults: { type: "number", description: "Maximum results (default 5)." },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description:
      "Fetch clean Markdown from a specific public web URL via Verso Cloud Reader. Long pages come back one slice at a time: pass find (a section number like \"4.2\" or a heading) to start right before it, or offset = nextOffset to keep reading. The response reports totalChars, offset, hasMore and nextOffset, plus matched/matchOffset with find.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http(s) URL to read." },
        maxChars: { type: "number", description: "Max Markdown characters to return (default 6000, max 12000)." },
        offset: { type: "number", description: "Character offset to start from (default 0); pass nextOffset to continue." },
        find: { type: "string", description: "Case-insensitive text to jump to, searched from offset (e.g. \"4.2\")." },
      },
      required: ["url"],
    },
  },
  {
    name: "pdf_vision",
    description:
      "Analyze a base64 PNG/JPEG page or figure via Verso Cloud Vision to extract equations, tables, and structure.",
    inputSchema: {
      type: "object",
      properties: {
        imageBase64: { type: "string", description: "Base64-encoded image bytes." },
        mimeType: { type: "string", description: "MIME type (default image/png)." },
        prompt: { type: "string", description: "Analysis instruction." },
      },
      required: ["imageBase64", "prompt"],
    },
  },
  {
    name: "artifact_publish",
    description:
      "Publish a self-contained HTML/SVG Verso Artifact to Cloudflare R2 and return a persistent hosted share URL.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        html: { type: "string" },
      },
      required: ["title", "html"],
    },
  },
];

export type CloudToolPostFn = (
  url: string,
  token: string,
  body: string,
) => Promise<{ ok: boolean; status: number; json: unknown }>;

export class VersoToolExecutor {
  private remoteCloudTools: ToolDefinition[] | null = null;
  private remoteCloudToolsFetchedAt = 0;
  private remoteCloudToolsCacheKey = "";

  constructor(
    private store: VersoStore,
    private vault: VaultBridge,
    private postCloudTool?: CloudToolPostFn,
  ) {}

  getDefinitions(includeWaitForTasks = true, includeCloudTools = false): ToolDefinition[] {
    const base = includeWaitForTasks
      ? VERSO_TOOL_DEFINITIONS
      : VERSO_TOOL_DEFINITIONS.filter((t) => t.name !== "verso_wait_for_tasks");
    let tools = base;
    if (includeCloudTools) {
      const cloud = this.remoteCloudTools ?? VERSO_CLOUD_TOOL_DEFINITIONS;
      const localNames = new Set(base.map((t) => t.name));
      tools = [...base, ...cloud.filter((t) => !localNames.has(t.name))];
    }
    return this.humanReviewsSuggestions()
      ? tools.filter((t) => t.name !== "verso_review_suggestion")
      : tools;
  }

  /** In review mode only the human decides on diffs (via the editor buttons, which bypass `execute`). */
  private humanReviewsSuggestions(): boolean {
    return this.store.settings.defaultWriteMode === "suggestion";
  }

  /**
   * Dynamically discover available cloud tools from Verso Cloud's Remote MCP endpoint (`POST /mcp`, `tools/list`).
   * Only called on-demand when the user triggers an `@` task in Verso Cloud mode (never on startup).
   * Cached in memory for 10 minutes; gracefully falls back to built-in definitions on network error.
   */
  async discoverCloudTools(): Promise<ToolDefinition[]> {
    const base = this.store.settings.cloudWorkerUrl.trim().replace(/\/+$/, "");
    const token = this.store.settings.cloudToken.trim();
    if (!base || !token || !this.postCloudTool) {
      return VERSO_CLOUD_TOOL_DEFINITIONS;
    }

    const cacheKey = `${base}|${token.slice(0, 12)}`;
    const now = Date.now();
    if (
      this.remoteCloudTools &&
      this.remoteCloudTools.length > 0 &&
      this.remoteCloudToolsCacheKey === cacheKey &&
      now - this.remoteCloudToolsFetchedAt < 10 * 60 * 1000
    ) {
      return this.remoteCloudTools;
    }

    try {
      const res = await this.postCloudTool(
        `${base}/mcp`,
        token,
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );
      const rpc = res.json as {
        result?: {
          tools?: Array<{
            name?: string;
            description?: string;
            statusLabel?: { en?: string; zh?: string };
            inputSchema?: ToolDefinition["inputSchema"];
          }>;
        };
      };
      const rawTools = rpc?.result?.tools;
      if (res.ok && Array.isArray(rawTools) && rawTools.length > 0) {
        const parsed: ToolDefinition[] = [];
        for (const item of rawTools) {
          if (!item?.name || !item?.inputSchema || item.inputSchema.type !== "object") continue;
          parsed.push({
            name: String(item.name),
            description: String(item.description ?? ""),
            ...(item.statusLabel?.en && item.statusLabel?.zh
              ? {
                  statusLabel: {
                    en: String(item.statusLabel.en),
                    zh: String(item.statusLabel.zh),
                  },
                }
              : {}),
            inputSchema: {
              type: "object",
              properties: item.inputSchema.properties ?? {},
              ...(Array.isArray(item.inputSchema.required)
                ? { required: item.inputSchema.required.map(String) }
                : {}),
            },
          });
        }
        if (parsed.length > 0) {
          this.remoteCloudTools = parsed;
          this.remoteCloudToolsFetchedAt = now;
          this.remoteCloudToolsCacheKey = cacheKey;
          return parsed;
        }
      }
    } catch {
      // Non-blocking fallback to static definitions
    }
    return this.remoteCloudTools ?? VERSO_CLOUD_TOOL_DEFINITIONS;
  }

  async getDefinitionsAsync(
    includeWaitForTasks = true,
    includeCloudTools = false,
  ): Promise<ToolDefinition[]> {
    if (includeCloudTools) {
      await this.discoverCloudTools();
    }
    return this.getDefinitions(includeWaitForTasks, includeCloudTools);
  }

  getRemoteToolStatusLabel(name: string, locale: "en" | "zh"): string | null {
    const found = this.remoteCloudTools?.find((t) => t.name === name);
    return found?.statusLabel?.[locale] ?? null;
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    opts?: { allowCloudTools?: boolean },
  ): Promise<ToolCallResult> {
    try {
      switch (name) {
        case "verso_read_note":
          return await this.readNote(stringArg(args.path));
        case "verso_get_style":
          return await this.getStyle();
        case "verso_record_style":
          return await this.recordStyle(
            stringArg(args.rule),
            optionalString(args.category),
          );
        case "verso_edit_note":
          return await this.editNote(
            stringArg(args.path),
            stringArg(args.expectedRevision),
            (args.edits as NoteEditOp[]) ?? [],
          );
        case "verso_propose_suggestion":
          return await this.proposeSuggestion({
            path: stringArg(args.path),
            expectedRevision: stringArg(args.expectedRevision),
            mode: optionalString(args.mode),
            targetText: stringArg(args.targetText),
            replacementText: stringArg(args.replacementText),
            commentId: optionalString(args.commentId),
            rationale: optionalString(args.rationale),
          });
        case "verso_review_suggestion":
          if (this.humanReviewsSuggestions()) {
            return {
              ok: false,
              error:
                "Suggestion review mode is on: only the human can Accept/Reject suggestions in the editor. Leave the diff pending and reply to the comment.",
            };
          }
          return await this.reviewSuggestion(
            stringArg(args.suggestionId),
            args.decision === "reject" ? "reject" : "accept",
          );
        case "verso_reply_comment":
          return this.replyComment(
            stringArg(args.commentId),
            stringArg(args.message),
            Boolean(args.resolve),
          );
        case "verso_create_artifact":
          return await this.createArtifact({
            title: stringArg(args.title, "Diagram"),
            html: stringArg(args.html),
            notePath: optionalString(args.notePath),
            expectedRevision: optionalString(args.expectedRevision),
            replaceTargetText: optionalString(args.replaceTargetText),
            embedDirectly:
              args.embedDirectly !== undefined ? Boolean(args.embedDirectly) : undefined,
            commentId: optionalString(args.commentId),
          });
        case "verso_search_vault":
          return await this.searchVault(
            stringArg(args.query),
            typeof args.limit === "number" ? args.limit : 8,
          );
        case "verso_read_file_context":
          return await this.readFileContext(stringArg(args.path), {
            page: optionalNumber(args.page),
            pageEnd: optionalNumber(args.pageEnd),
            query: optionalString(args.query),
          });
        case "verso_canvas_read":
          return await this.canvasRead(
            stringArg(args.path),
            Array.isArray(args.selectedNodeIds)
              ? args.selectedNodeIds.map(String)
              : undefined,
          );
        case "verso_canvas_mutate":
          return await this.canvasMutate(
            stringArg(args.path),
            stringArg(args.expectedRevision),
            (args.ops as CanvasMutationOp[]) ?? [],
            Array.isArray(args.anchorNodeIds) ? args.anchorNodeIds.map(String) : undefined,
          );
        case "verso_wait_for_tasks":
          return await this.waitForTasks(
            typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : 30,
          );
        default: {
          // Any non-local tool in Verso Cloud mode is dynamically dispatched via Remote MCP (`POST /mcp`, `tools/call`),
          // so new cloud tools work immediately without updating the plugin.
          // Honor task-scoped `opts.allowCloudTools` so switching engine settings mid-flight never breaks an active run.
          const allowCloud =
            opts?.allowCloudTools ?? this.store.settings.engineMode === "verso_cloud";
          if (allowCloud && this.store.settings.cloudToken.trim() && this.postCloudTool) {
            return await this.callRemoteMcpTool(name, args);
          }
          return { ok: false, error: `Unknown tool: ${name}` };
        }
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async readNote(path: string): Promise<ToolCallResult> {
    if (!path) return { ok: false, error: "path is required." };
    const content = await this.vault.readFile(path);
    if (content === null) {
      return { ok: false, error: `Note not found: ${path}` };
    }
    const revision = computeRevision(content);
    const allOpenThreads = this.store.getThreadsForPath(path, false);
    const unresolvedHumanThreads = allOpenThreads.filter((t) => {
      const last = t.messages[t.messages.length - 1];
      return last?.author === "human";
    });
    const awaitingHumanThreads = allOpenThreads.filter((t) => {
      const last = t.messages[t.messages.length - 1];
      return last?.author === "ai";
    });
    const pendingSuggestions = this.store.getPendingSuggestions(path);

    const vaultName = this.vault.getVaultName?.();
    const topFolders = this.vault.listTopLevelFolders?.();

    const rawLines = content.split("\n");
    const sectionLines: Array<{ line: number; endLine: number; title: string }> = [];
    for (let i = 0; i < rawLines.length; i++) {
      const m = rawLines[i].match(/^#{1,6}\s+(.+)$/);
      if (m) {
        if (sectionLines.length > 0) {
          sectionLines[sectionLines.length - 1].endLine = Math.max(
            sectionLines[sectionLines.length - 1].line,
            i,
          );
        }
        sectionLines.push({ line: i + 1, endLine: rawLines.length, title: m[1].trim() });
      }
    }
    const linkedPdfs = Array.from(
      new Set(
        [...content.matchAll(/\[\[([^\]|#]+\.pdf)(?:[#|][^\]]*)?\]\]/gi)].map((m) => m[1].trim()),
      ),
    );

    return {
      ok: true,
      data: {
        ...(vaultName ? { vaultName } : {}),
        ...(topFolders && topFolders.length > 0 ? { topFolders } : {}),
        path,
        revision,
        lineCount: rawLines.length,
        ...(sectionLines.length > 0 ? { sectionLines } : {}),
        ...(linkedPdfs.length > 0 ? { linkedPdfs } : {}),
        defaultWriteMode: this.store.settings.defaultWriteMode,
        content,
        unresolvedHumanThreads,
        awaitingHumanThreads,
        pendingSuggestions,
      },
    };
  }

  private async getStyle(): Promise<ToolCallResult> {
    const stylePath = this.store.settings.styleNotePath;
    const content = await this.vault.readFile(stylePath);
    return {
      ok: true,
      data: {
        styleNotePath: stylePath,
        content:
          content ??
          "# Style Guide\n(No durable style rules recorded yet. Match the note's existing voice and clarity.)",
      },
    };
  }

  private async recordStyle(rule: string, category?: string): Promise<ToolCallResult> {
    if (!rule.trim()) return { ok: false, error: "rule is required." };
    const stylePath = this.store.settings.styleNotePath;
    const existing = (await this.vault.readFile(stylePath)) ?? "# Verso Durable Style Signals\n";
    const stamp = new Date().toISOString().slice(0, 10);
    const prefix = category ? `**[${category}]** ` : "";
    const line = `- (${stamp}) ${prefix}${rule.trim()}`;
    const updated = existing.endsWith("\n") ? `${existing}${line}\n` : `${existing}\n${line}\n`;
    await this.vault.writeFile(stylePath, updated);
    this.store.addActivity(stylePath, `Recorded durable style rule: ${rule.trim().slice(0, 60)}`, "done");
    return { ok: true, data: { styleNotePath: stylePath, recorded: line } };
  }

  private async editNote(
    path: string,
    expectedRevision: string,
    edits: NoteEditOp[],
  ): Promise<ToolCallResult> {
    if (!path) return { ok: false, error: "path is required." };
    if (!Array.isArray(edits) || edits.length === 0) {
      return { ok: false, error: "edits must be a non-empty array." };
    }
    const current = await this.vault.readFile(path);
    if (current === null) {
      return { ok: false, error: `Note not found: ${path}` };
    }
    const currentRevision = computeRevision(current);
    if (expectedRevision && expectedRevision !== currentRevision) {
      return {
        ok: false,
        error: `Revision mismatch on ${path}: expected ${expectedRevision}, actual ${currentRevision}. Call verso_read_note first before retrying.`,
      };
    }

    const computed = computeTextEdits(current, edits);
    if (!computed.ok) {
      return { ok: false, error: computed.error };
    }

    await this.vault.applyNoteRangeEdits(path, computed.ranges, computed.newContent);
    const newRevision = computeRevision(computed.newContent);
    this.store.addActivity(path, `Applied ${edits.length} direct edit(s) (rev ${newRevision})`, "done");
    return {
      ok: true,
      data: { path, previousRevision: currentRevision, revision: newRevision, appliedCount: edits.length },
    };
  }

  private async proposeSuggestion(input: {
    path: string;
    expectedRevision: string;
    mode?: string;
    targetText: string;
    replacementText: string;
    commentId?: string;
    rationale?: string;
  }): Promise<ToolCallResult> {
    const mode = input.mode ?? "replace";
    if (mode !== "replace" && mode !== "append") {
      return { ok: false, error: 'mode must be "replace" or "append".' };
    }
    const current = await this.vault.readFile(input.path);
    if (current === null) {
      return { ok: false, error: `Note not found: ${input.path}` };
    }
    const currentRevision = computeRevision(current);
    if (input.expectedRevision && input.expectedRevision !== currentRevision) {
      return {
        ok: false,
        error: `Revision mismatch on ${input.path}: expected ${input.expectedRevision}, actual ${currentRevision}. Re-read before proposing suggestion.`,
      };
    }

    const eol = detectDominantEol(current);

    if (mode === "append") {
      if (!input.replacementText || !input.replacementText.trim()) {
        return { ok: false, error: "replacementText is required when mode is \"append\"." };
      }
      const replacementText = normalizeLineEndings(input.replacementText, eol).replace(/^(?:\r?\n)+/, "");
      const suggestion = this.store.createSuggestion({
        notePath: input.path,
        commentId: input.commentId,
        mode: "append",
        targetText: "",
        replacementText,
        rationale: input.rationale,
        expandOriginal: false,
      });
      this.store.addActivity(
        input.path,
        `Proposed append suggestion (${suggestion.id}): ${input.rationale || "ready for Accept/Reject"}`,
        "done",
        input.commentId,
      );
      return { ok: true, data: { suggestion } };
    }

    const matchedRange = findVerbatimRange(current, input.targetText);
    if (!matchedRange) {
      return {
        ok: false,
        error: `targetText not found verbatim in ${input.path}. Make sure targetText matches the exact text in the note.`,
      };
    }
    const verbatimTarget = current.slice(matchedRange.from, matchedRange.to);
    const normalizedReplacement = normalizeLineEndings(input.replacementText, eol);

    const { targetText, replacementText } = narrowSuggestion(current, verbatimTarget, normalizedReplacement);
    if (targetText === replacementText) {
      return { ok: false, error: "replacementText is identical to targetText; nothing to suggest." };
    }
    const anchor = input.commentId ? this.store.getThread(input.commentId)?.target.anchorText : undefined;
    const suggestion = this.store.createSuggestion({
      notePath: input.path,
      commentId: input.commentId,
      targetText,
      replacementText,
      rationale: input.rationale,
      // The reviewer must see their own words before accepting a rewrite of them.
      expandOriginal: !(anchor && anchor.includes(targetText.trim())),
    });
    this.store.addActivity(
      input.path,
      `Proposed suggestion (${suggestion.id}): ${input.rationale || "ready for Accept/Reject"}`,
      "done",
      input.commentId,
    );
    return { ok: true, data: { suggestion } };
  }

  async reviewSuggestion(
    suggestionId: string,
    decision: "accept" | "reject",
  ): Promise<ToolCallResult> {
    const suggestion = this.store.getSuggestion(suggestionId);
    if (!suggestion) {
      return { ok: false, error: `Suggestion not found: ${suggestionId}` };
    }
    if (suggestion.status !== "pending") {
      return { ok: false, error: `Suggestion ${suggestionId} is already ${suggestion.status}.` };
    }

    if (decision === "reject") {
      this.store.setSuggestionStatus(suggestionId, "rejected");
      this.store.addActivity(
        suggestion.notePath,
        `Rejected suggestion ${suggestionId}`,
        "done",
        suggestion.commentId,
      );
      return { ok: true, data: { suggestionId, status: "rejected" } };
    }

    const current = await this.vault.readFile(suggestion.notePath);
    if (current === null) {
      return { ok: false, error: `Note not found: ${suggestion.notePath}` };
    }

    let ranges;
    let newContent: string;
    if (suggestion.mode === "append") {
      const appended = computeAppendEdit(current, suggestion.replacementText);
      ranges = appended.ranges;
      newContent = appended.newContent;
    } else {
      const computed = computeTextEdits(current, [
        {
          mode: "replace",
          targetText: suggestion.targetText,
          replacementText: suggestion.replacementText,
        },
      ]);
      if (!computed.ok) {
        return { ok: false, error: computed.error };
      }
      ranges = computed.ranges;
      newContent = computed.newContent;
    }

    await this.vault.applyNoteRangeEdits(
      suggestion.notePath,
      ranges,
      newContent,
    );
    this.store.setSuggestionStatus(suggestionId, "accepted");
    if (suggestion.commentId) {
      this.store.resolveThread(suggestion.commentId);
    }
    this.store.addActivity(
      suggestion.notePath,
      `Accepted suggestion ${suggestionId}`,
      "done",
      suggestion.commentId,
    );
    return {
      ok: true,
      data: {
        suggestionId,
        status: "accepted",
        revision: computeRevision(newContent),
      },
    };
  }

  private replyComment(
    commentId: string,
    message: string,
    resolve: boolean,
  ): ToolCallResult {
    const updated = this.store.appendAiReply(commentId, message, resolve);
    if (!updated) {
      return { ok: false, error: `Comment thread not found: ${commentId}` };
    }
    this.store.addActivity(
      updated.target.path,
      resolve ? `Resolved comment: ${message.slice(0, 80)}` : `Awaiting reply: ${message.slice(0, 80)}`,
      resolve ? "done" : "awaiting_human",
      commentId,
    );
    return { ok: true, data: { commentId, status: updated.status } };
  }

  private async createArtifact(input: {
    title: string;
    html: string;
    notePath?: string;
    expectedRevision?: string;
    replaceTargetText?: string;
    embedDirectly?: boolean;
    commentId?: string;
  }): Promise<ToolCallResult> {
    const folder = this.store.settings.artifactFolder.replace(/\/+$/, "");
    const slug = slugifyTitle(input.title);
    const artifactPath = `${folder}/${slug}.html`;
    await this.vault.writeFile(artifactPath, input.html);

    const fence = [
      "```verso-artifact",
      `title: ${input.title}`,
      `src: ${artifactPath}`,
      "```",
    ].join("\n");

    let embedded: "direct" | "suggestion" | "none" = "none";
    let newRevision: string | undefined;

    if (input.notePath) {
      const direct =
        input.embedDirectly !== undefined
          ? input.embedDirectly
          : this.store.settings.defaultWriteMode === "direct";

      if (direct) {
        const editRes = await this.editNote(
          input.notePath,
          input.expectedRevision ?? "",
          [
            input.replaceTargetText
              ? {
                  mode: "replace",
                  targetText: input.replaceTargetText,
                  replacementText: fence,
                }
              : {
                  mode: "append",
                  replacementText: fence,
                },
          ],
        );
        if (!editRes.ok) return editRes;
        embedded = "direct";
        newRevision = (editRes.data as { revision?: string })?.revision;
      } else if (input.replaceTargetText) {
        const sugRes = await this.proposeSuggestion({
          path: input.notePath,
          expectedRevision: input.expectedRevision ?? "",
          targetText: input.replaceTargetText,
          replacementText: fence,
          commentId: input.commentId,
          rationale: input.title,
        });
        if (!sugRes.ok) return sugRes;
        embedded = "suggestion";
      }
    }

    this.store.addActivity(
      input.notePath ?? artifactPath,
      `Created Verso Artifact "${input.title}" (${embedded})`,
      "done",
      input.commentId,
    );
    return {
      ok: true,
      data: { title: input.title, artifactPath, fence, embedded, revision: newRevision },
    };
  }

  private async searchVault(query: string, limit: number): Promise<ToolCallResult> {
    const hits = await this.vault.searchVault(query, limit);
    const vaultName = this.vault.getVaultName?.();
    return {
      ok: true,
      data: {
        ...(vaultName ? { vaultName } : {}),
        query,
        count: hits.length,
        hits,
      },
    };
  }

  private async readFileContext(path: string, pdf: PdfReadOptions): Promise<ToolCallResult> {
    const info = await this.vault.getFileContext(path, pdf);
    if (!info) return { ok: false, error: `File not found: ${path}` };
    return { ok: true, data: info };
  }

  private async canvasRead(
    path: string,
    selectedNodeIds?: string[],
  ): Promise<ToolCallResult> {
    if (!path) return { ok: false, error: "path is required." };
    const raw = await this.vault.readFile(path);
    if (raw === null) return { ok: false, error: `Canvas not found: ${path}` };
    const revision = computeRevision(raw);
    let parsed: CanvasDocument;
    try {
      const json = JSON.parse(raw) as Partial<CanvasDocument>;
      parsed = {
        nodes: Array.isArray(json.nodes) ? json.nodes : [],
        edges: Array.isArray(json.edges) ? json.edges : [],
      };
    } catch (err) {
      return { ok: false, error: `Invalid canvas JSON in ${path}: ${String(err)}` };
    }

    const enrichedNodes = await Promise.all(
      parsed.nodes.map(async (node) => {
        if (node.type === "file" && node.file) {
          const content = await this.vault.readFile(node.file);
          return {
            ...node,
            selected: selectedNodeIds ? selectedNodeIds.includes(node.id) : false,
            filePreview: content ? content.slice(0, 1200) : undefined,
          };
        }
        return {
          ...node,
          selected: selectedNodeIds ? selectedNodeIds.includes(node.id) : false,
        };
      }),
    );

    const unresolvedHumanThreads = this.store.getActionableHumanThreads(path);

    return {
      ok: true,
      data: {
        path,
        revision,
        selectedNodeIds: selectedNodeIds ?? [],
        nodes: enrichedNodes,
        edges: parsed.edges,
        unresolvedHumanThreads,
      },
    };
  }

  private async canvasMutate(
    path: string,
    expectedRevision: string,
    ops: CanvasMutationOp[],
    anchorNodeIds?: string[],
  ): Promise<ToolCallResult> {
    if (!path) return { ok: false, error: "path is required." };
    if (!Array.isArray(ops) || ops.length === 0) {
      return { ok: false, error: "ops must be a non-empty array." };
    }
    const raw = await this.vault.readFile(path);
    if (raw === null) return { ok: false, error: `Canvas not found: ${path}` };
    const currentRevision = computeRevision(raw);
    if (expectedRevision && expectedRevision !== currentRevision) {
      return {
        ok: false,
        error: `Canvas revision mismatch on ${path}: expected ${expectedRevision}, actual ${currentRevision}. Re-read with verso_canvas_read first.`,
      };
    }

    let parsed: CanvasDocument;
    try {
      const json = JSON.parse(raw) as Partial<CanvasDocument>;
      parsed = {
        nodes: Array.isArray(json.nodes) ? json.nodes : [],
        edges: Array.isArray(json.edges) ? json.edges : [],
      };
    } catch (err) {
      return { ok: false, error: `Invalid canvas JSON: ${String(err)}` };
    }

    const result = applyCanvasMutations(parsed, ops, anchorNodeIds);
    const nextRaw = JSON.stringify(result.doc, null, 2);
    await this.vault.writeFile(path, nextRaw);
    await this.vault.refreshCanvasIfOpen(path);

    const nextRevision = computeRevision(nextRaw);
    this.store.addActivity(
      path,
      `Mutated canvas (${ops.length} op(s), created ${result.createdIds.length} item(s))`,
      "done",
    );
    return {
      ok: true,
      data: {
        path,
        previousRevision: currentRevision,
        revision: nextRevision,
        createdIds: result.createdIds,
      },
    };
  }

  private async callRemoteMcpTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    const base = this.store.settings.cloudWorkerUrl.trim().replace(/\/+$/, "");
    const token = this.store.settings.cloudToken.trim();
    if (!base || !token) {
      return {
        ok: false,
        error: "Verso Cloud token is not configured. Activate Verso Cloud in settings.",
      };
    }
    if (!this.postCloudTool) {
      return {
        ok: false,
        error: "Cloud HTTP client is not configured.",
      };
    }
    const res = await this.postCloudTool(
      `${base}/mcp`,
      token,
      JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    );
    const rpc = (res.json ?? {}) as {
      error?: { message?: string };
      result?: {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
      };
    };
    if (!res.ok) {
      return {
        ok: false,
        error: rpc.error?.message ?? `Verso Cloud MCP HTTP ${res.status}`,
      };
    }
    if (rpc.error) {
      return { ok: false, error: rpc.error.message ?? "Remote MCP error" };
    }
    const text = rpc.result?.content?.[0]?.text ?? "";
    if (text) {
      try {
        const parsed = JSON.parse(text) as ToolCallResult;
        if (typeof parsed === "object" && parsed !== null && "ok" in parsed) {
          return parsed;
        }
        return { ok: !rpc.result?.isError, data: parsed };
      } catch {
        return rpc.result?.isError
          ? { ok: false, error: text }
          : { ok: true, data: { text } };
      }
    }
    return rpc.result?.isError
      ? { ok: false, error: `Remote MCP tool ${name} failed.` }
      : { ok: true, data: {} };
  }

  private async waitForTasks(timeoutSeconds: number): Promise<ToolCallResult> {
    const events = await this.store.waitForExternalTasks(timeoutSeconds * 1000);
    if (events.length === 0) {
      return { ok: true, data: { tasks: [], message: "No new tasks within timeout." } };
    }

    const tasks = events
      .map((ev) => {
        const thread = this.store.getThread(ev.triggerCommentId);
        if (!thread) return null;
        return {
          eventId: ev.eventId,
          targetPath: ev.targetPath,
          commentId: thread.id,
          target: thread.target,
          prompt: buildReviewPrompt({
            targetPath: ev.targetPath,
            triggerThread: thread,
            writeMode: this.store.settings.defaultWriteMode,
          }),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return { ok: true, data: { tasks } };
  }
}

/** Tool arguments are untyped JSON from a model; a non-scalar value reads as missing. */
function stringArg(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

function optionalString(value: unknown): string | undefined {
  return stringArg(value) || undefined;
}

function optionalNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Shrinks a suggestion to the lines that actually change. Models often copy unchanged neighbor
 * paragraphs into targetText and replacementText, or append the paragraph after the directive to
 * the replacement; either way the reviewer cannot tell whether their text was touched, and Accept
 * would duplicate or silently rewrite it. Kept only while the narrowed target still resolves to the
 * same spot, since suggestions are applied at the first occurrence of targetText.
 */
export function narrowSuggestion(
  note: string,
  targetText: string,
  replacementText: string,
): { targetText: string; replacementText: string } {
  const start = note.indexOf(targetText);
  const targetEol = targetText.includes("\r\n") ? "\r\n" : "\n";
  const repEol = replacementText.includes("\r\n") ? "\r\n" : targetEol;
  const target = targetText.split(targetEol);
  const replacement = replacementText.split(repEol);

  const following = note.slice(start + targetText.length).replace(/^\r?\n/, "").split(/\r?\n/);
  for (let k = Math.min(following.length, replacement.length - 1); k > 0; k--) {
    const copied = following.slice(0, k);
    if (copied.join("").trim() && replacement.slice(-k).join("\n") === copied.join("\n")) {
      replacement.splice(replacement.length - k);
      while (replacement.length > 1 && !replacement[replacement.length - 1].trim()) replacement.pop();
      break;
    }
  }

  let head = 0;
  while (head < target.length - 1 && head < replacement.length - 1 && target[head] === replacement[head]) head++;
  let tail = 0;
  while (
    tail < target.length - head - 1 &&
    tail < replacement.length - head - 1 &&
    target[target.length - 1 - tail] === replacement[replacement.length - 1 - tail]
  ) {
    tail++;
  }
  const narrowed = {
    targetText: target.slice(head, target.length - tail).join(targetEol),
    replacementText: replacement.slice(head, replacement.length - tail).join(repEol),
  };
  const offset = target.slice(0, head).join(targetEol).length + (head > 0 ? targetEol.length : 0);
  return narrowed.targetText.trim() && note.indexOf(narrowed.targetText) === start + offset
    ? narrowed
    : { targetText, replacementText: replacement.join(repEol) };
}

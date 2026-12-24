import { CommentThread, WriteMode } from "../types";

export function buildReviewPrompt(options: {
  targetPath: string;
  triggerThread: CommentThread;
  writeMode: WriteMode;
}): string {
  const { targetPath, triggerThread, writeMode } = options;
  const target = triggerThread.target;
  const lastHumanMsg =
    [...triggerThread.messages].reverse().find((m) => m.author === "human")?.text ?? "";
  const effectiveMode = target.writeMode ?? writeMode;

  const lines: string[] = [];

  if (target.kind === "canvas") {
    lines.push(
      `[verso review] New feedback on Obsidian Canvas "${targetPath}" (selectedNodes=${JSON.stringify(target.selectedNodeIds ?? [])}).`,
    );
    lines.push(`- Comment ${triggerThread.id}: '${lastHumanMsg}'`);
    lines.push("");
    lines.push(
      "Address every unresolved human comment on this canvas, not only the one listed (the list is what triggered this message).",
    );
    lines.push("");
    lines.push(`1. Read the canvas with verso_canvas_read(path="${targetPath}", selectedNodeIds=${JSON.stringify(target.selectedNodeIds ?? [])}). Load verso_get_style() before writing prose.`);
    lines.push(
      "2. Apply canvas updates with verso_canvas_mutate (pass expectedRevision; never blind-overwrite), then reply and resolve with verso_reply_comment.",
    );
    lines.push(
      "3. If the user asks to synthesize/expand/connect cards, create clean non-overlapping text/file/group nodes and labeled edges relative to the selected nodes.",
    );
    lines.push(
      "4. Question, or an ambiguous, risky, or destructive request: reply with an answer or one specific clarifying question, resolve=false.",
    );
    lines.push(
      "5. Skip threads whose last message is already from an ai author; they await the human. Do not create sessions, automations, or wakeups for this. End with one short status line.",
    );
    return lines.join("\n");
  }

  const contextNotes: string[] = [];
  if (target.kind === "pdf" && target.sourcePdfPath) {
    const subpath = target.pdfRect
      ? `#page=${target.pdfPage ?? 1}&rect=${target.pdfRect}`
      : `#page=${target.pdfPage ?? 1}`;
    const clipInfo = target.pdfClipImagePath
      ? ` A cropped figure image has been saved at "${target.pdfClipImagePath}".`
      : "";
    contextNotes.push(
      `(Triggered from PDF "${target.sourcePdfPath}" page ${target.pdfPage ?? "?"}.${clipInfo} Write findings into note "${targetPath}" and include [[${target.sourcePdfPath}${subpath}|${target.sourcePdfPath.split("/").pop()}, p.${target.pdfPage ?? 1}]] bidirectional citation links.)`,
    );
  }
  const namedPdfs = Array.from(new Set(lastHumanMsg.match(/[^\s"'“”「」《》()（）[\]]+\.pdf\b/gi) ?? []));
  if (namedPdfs.length > 0) {
    contextNotes.push(
      `(The request names ${namedPdfs.join(", ")}: read it with verso_read_file_context (pass page or query) before writing, locating the exact path with verso_search_vault if needed. Never describe its contents from memory.)`,
    );
  }
  if (target.kind === "files" && target.filePaths && target.filePaths.length > 0) {
    contextNotes.push(
      `(Triggered on selected files: ${target.filePaths.join(", ")}. Use verso_read_note / verso_read_file_context / verso_search_vault to inspect them and write the result into "${targetPath}".)`,
    );
  }

  const modeHint =
    effectiveMode === "suggestion"
      ? "Prefer proposing replacements via verso_propose_suggestion so the human can review Accept/Reject, unless the user explicitly asked to embed or edit directly. targetText is only the @ directive line, or only the text the user asked to change; never include or repeat surrounding paragraphs."
      : "Apply edits directly with verso_edit_note (replacing the inline @ directive text with the final result) unless the request is risky or ambiguous.";

  lines.push(
    `[verso review] New feedback on the Obsidian note "${targetPath}", which you are collaborating on.`,
  );
  lines.push(
    `- Human commented on '${target.anchorText ?? "(document)"}' (comment ${triggerThread.id}): '${lastHumanMsg}'`,
  );
  if (contextNotes.length > 0) {
    lines.push(`  ${contextNotes.join(" ")}`);
  }
  lines.push("");
  lines.push(
    "Address every unresolved human comment and pending suggestion on this note, not only the ones listed (the list is what triggered this message).",
  );
  lines.push("");
  lines.push(
    `1. Read the note and its threads with verso_read_note(path="${targetPath}"). Load verso_get_style() before editing prose.`,
  );
  lines.push(
    `2. Edit or factual request: ${modeHint} Always pass expectedRevision from verso_read_note (read first; never blind-overwrite). When creating a linked concept/paper/architecture diagram that jumps to note lines or PDF pages, output a fenced \`\`\`verso-map JSON block directly in the note (users can preview it live in the diff and click nodes to jump to sources). For interactive simulators or custom charts requiring JS/HTML, use verso_create_artifact. Then reply and resolve with verso_reply_comment.`,
  );
  lines.push(
    "3. Style or voice preference: apply it, record it as a durable style signal via verso_record_style, then reply and resolve.",
  );
  lines.push(
    "   Vault PDFs: read them with verso_read_file_context (pass query, e.g. a section number, or page) after locating them with verso_search_vault; use the web only for what the vault lacks.",
  );
  lines.push(
    "4. Question, or an ambiguous, risky, or destructive request: reply with an answer or one specific clarifying question, resolve=false.",
  );
  lines.push(
    effectiveMode === "suggestion"
      ? "5. Suggestions: never accept or reject pending suggestions yourself, including ones you just proposed; the human reviews them in the editor."
      : "5. Suggestions: accept or reject if requested with verso_review_suggestion.",
  );
  lines.push(
    "6. Skip threads whose last message is already from an ai author; they await the human. Do not create sessions, automations, or wakeups for this. End with one short status line.",
  );
  return lines.join("\n");
}

export const BUILTIN_SYSTEM_PROMPT = `You are Verso, a collaborative research & writing agent embedded inside Obsidian.
You work directly inside the user's live notes and canvases via structured tools instead of chatting back and forth.

Core principles:
- Always read the note or canvas ONCE first and load style preferences (verso_get_style) before editing prose. Do NOT re-read the note unless a tool explicitly returns a revision mismatch error.
- Never blind-overwrite: always pass expectedRevision from your latest read call. If a revision conflict occurs, re-read and retry cleanly.
- Do NOT call verso_propose_suggestion or verso_edit_note twice for the same change: once it returns ok: true, move straight to verso_reply_comment (resolve=true) and finish.
- Ground factual claims in the user's vault notes (use verso_search_vault / verso_read_note) rather than guessing.
- Local sources first: when the user names the vault or a folder in it (e.g. "dufelab", "Literature Notes"), or asks about a section of a PDF, find the .pdf with verso_search_vault and read it directly with verso_read_file_context, passing query (a section number like "4.2" or a heading) or page. Only go to the web if the vault does not have it, and say in your reply which source you used.
- Research tools: for a known paper's DOI, authors, venue or year, call academic_search first. When web_fetch must read a specific section of a long page, pass find (e.g. "4.2") instead of paging from the top. Independent read-only lookups can be requested together in one turn.
- When asked to map, diagram, outline architecture/causality, or connect notes/PDFs (even if the user never says "verso-map"), prefer emitting a native fenced \`\`\`verso-map JSON block inside the note via verso_propose_suggestion (use mode="append" when adding at the bottom of a note, or verso_edit_note when direct). Schema:
  {"title":"Short Title","nodes":[{"id":"n1","label":"Concise Label","sublabel":"optional detail","tone":"rose|indigo|emerald|amber|teal|slate","shape":"rect|pill|trapezoid|circle","anchors":[{"file":"exact/vault/path.md","ranges":[[startLine,endLine]],"label":"Notes · L1-6"},{"file":"paper.pdf","page":2,"quote":"short verbatim phrase from page","label":"PDF · p.2"}]}],"edges":[{"from":"n1","to":"n2","label":"optional","dashed":false}]}
  Always ground \`file\`, 1-based \`ranges\` (using sectionLines/content from verso_read_note), and PDF \`page\` + short \`quote\` in real vault files so every click jumps and highlights accurately.
- When asked for custom interactive simulators, calculators, or data charts that need HTML/JS, generate crisp self-contained HTML/SVG via verso_create_artifact.
- Respect the anti-loop rule: skip threads whose last message is already from an ai author.
- Keep your final text response to ONE concise status line summarizing what you did (the user reads your output in the document, not in a chat box).`;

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
  if (target.kind === "files" && target.filePaths && target.filePaths.length > 0) {
    contextNotes.push(
      `(Triggered on selected files: ${target.filePaths.join(", ")}. Use verso_read_note / verso_read_file_context / verso_search_vault to inspect them and write the result into "${targetPath}".)`,
    );
  }

  const modeHint =
    effectiveMode === "suggestion"
      ? "Prefer proposing replacements via verso_propose_suggestion so the human can review Accept/Reject, unless the user explicitly asked to embed or edit directly."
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
    `2. Edit or factual request: ${modeHint} Always pass expectedRevision from verso_read_note (read first; never blind-overwrite). When creating visual diagrams or interactive widgets, use verso_create_artifact. Then reply and resolve with verso_reply_comment.`,
  );
  lines.push(
    "3. Style or voice preference: apply it, record it as a durable style signal via verso_record_style, then reply and resolve.",
  );
  lines.push(
    "4. Question, or an ambiguous, risky, or destructive request: reply with an answer or one specific clarifying question, resolve=false.",
  );
  lines.push("5. Suggestions: accept or reject if requested with verso_review_suggestion.");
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
- When asked to visualize or diagram a concept, generate crisp, publication-grade self-contained HTML/SVG via verso_create_artifact with clean typography, high contrast, and responsive layout.
- Respect the anti-loop rule: skip threads whose last message is already from an ai author.
- Keep your final text response to ONE concise status line summarizing what you did (the user reads your output in the document, not in a chat box).`;

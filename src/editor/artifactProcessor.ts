import { App, Notice, TFile, normalizePath } from "obsidian";

interface ParsedArtifactBlock {
  title: string;
  src?: string;
  height?: number;
  inlineHtml?: string;
}

function parseArtifactSource(source: string): ParsedArtifactBlock {
  const trimmed = source.trim();
  // Support raw inline HTML/SVG directly if it starts with "<"
  if (trimmed.startsWith("<")) {
    return { title: "Verso Artifact", inlineHtml: trimmed };
  }

  let title = "Verso Artifact";
  let src: string | undefined;
  let height: number | undefined;
  const bodyLines: string[] = [];
  let inMetadata = true;

  for (const line of source.split("\n")) {
    if (inMetadata) {
      const m = line.match(/^(title|src|height)\s*:\s*(.+)$/i);
      if (m) {
        const key = m[1].toLowerCase();
        const val = m[2].trim();
        if (key === "title") title = val;
        if (key === "src") src = val;
        if (key === "height") {
          const parsed = parseInt(val, 10);
          if (!Number.isNaN(parsed) && parsed >= 120) height = parsed;
        }
        continue;
      }
      if (line.trim() === "") continue;
      inMetadata = false;
    }
    bodyLines.push(line);
  }

  const inlineHtml = bodyLines.join("\n").trim() || undefined;
  return { title, src, height, inlineHtml };
}

function wrapArtifactHtml(rawHtml: string, frameId: string): string {
  const resizeScript = `<script>
(function() {
  function report() {
    var h = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    window.parent.postMessage({ type: "verso-artifact-resize", frameId: ${JSON.stringify(frameId)}, height: h }, "*");
  }
  window.addEventListener("load", report);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(report).observe(document.documentElement);
  }
  window.setTimeout(report, 120);
  window.setTimeout(report, 450);
})();
</script>`;

  if (/<html[\s>]/i.test(rawHtml)) {
    if (/<\/body>/i.test(rawHtml)) {
      return rawHtml.replace(/<\/body>/i, `${resizeScript}</body>`);
    }
    return rawHtml + resizeScript;
  }

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 16px;
    background: #ffffff;
    color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  svg { max-width: 100%; height: auto; display: block; margin: 0 auto; }
</style>
</head>
<body>
${rawHtml}
${resizeScript}
</body>
</html>`;
}

export function registerVersoArtifactProcessor(
  app: App,
  register: (
    language: string,
    handler: (source: string, el: HTMLElement) => Promise<void> | void,
  ) => void,
  registerWindowMessage: (handler: (event: MessageEvent) => void) => void,
): void {
  const frameMap = new Map<string, HTMLIFrameElement>();

  registerWindowMessage((event) => {
    const data = event.data as { type?: string; frameId?: string; height?: number } | null;
    if (!data || data.type !== "verso-artifact-resize" || !data.frameId || !data.height) return;
    const iframe = frameMap.get(data.frameId);
    if (!iframe) return;
    const clamped = Math.max(180, Math.min(data.height + 8, 1200));
    iframe.setCssStyles({ height: `${clamped}px` });
  });

  register("verso-artifact", async (source, el) => {
    const parsed = parseArtifactSource(source);
    const frameId = `vf_${Math.random().toString(36).slice(2, 10)}`;

    const container = el.createDiv({ cls: "verso-artifact-card" });

    const controls = container.createDiv({ cls: "verso-artifact-floating-controls" });
    const reloadBtn = controls.createEl("button", {
      cls: "verso-artifact-btn",
      text: "↻",
      attr: { title: "Reload" },
    });
    const copyBtn = controls.createEl("button", {
      cls: "verso-artifact-btn",
      text: "Copy",
      attr: { title: "Copy HTML" },
    });
    const openBtn = controls.createEl("button", {
      cls: "verso-artifact-btn",
      text: "↗",
      attr: { title: "Open in new window" },
    });

    const iframe = container.createEl("iframe", {
      cls: "verso-artifact-frame",
      attr: {
        sandbox: "allow-scripts",
        title: parsed.title,
      },
    });
    iframe.setCssStyles({ height: `${parsed.height ?? 340}px` });
    frameMap.set(frameId, iframe);

    let lastHtml = "";

    const loadContent = async (): Promise<void> => {
      if (parsed.src) {
        const file = app.vault.getAbstractFileByPath(normalizePath(parsed.src));
        if (file instanceof TFile) {
          lastHtml = await app.vault.read(file);
        } else {
          lastHtml = `<div style="padding:20px;color:#b91c1c;font-family:sans-serif;">Artifact file not found: <code>${parsed.src}</code></div>`;
        }
      } else {
        lastHtml =
          parsed.inlineHtml ??
          `<div style="padding:20px;color:#6b7280;font-family:sans-serif;">Empty artifact block.</div>`;
      }
      iframe.srcdoc = wrapArtifactHtml(lastHtml, frameId);
    };

    reloadBtn.addEventListener("click", () => {
      void loadContent();
    });

    copyBtn.addEventListener("click", () => {
      void navigator.clipboard
        .writeText(lastHtml)
        .then(() => {
          new Notice("Copied Verso Artifact HTML.");
        })
        .catch(() => {
          new Notice("Clipboard copy failed.");
        });
    });

    openBtn.addEventListener("click", () => {
      if (parsed.src) {
        void app.workspace.openLinkText(parsed.src, "", true);
      } else {
        const blob = new Blob([lastHtml], { type: "text/html" });
        const url = URL.createObjectURL(blob);
        window.open(url, "_blank");
      }
    });

    await loadContent();
  });
}

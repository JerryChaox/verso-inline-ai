# Verso Inline

[![Join Discord](https://img.shields.io/badge/Discord-Join%20Community-5865F2?logo=discord&logoColor=white)](https://discord.gg/Ug6sdzPBsk)

*Don't let your reading notes die in a cloud chat sidebar — write, verify, and build clickable local thinking maps (`verso-map`) right inside your Markdown notes.*

## Interactive `verso-map` Thinking Maps & Split-Screen PDF Sync

- **Thinking maps that live in your note**: A `verso-map` is a plain-text code block inside your Markdown, so it stays local, diffable and yours. Ask `@` to draw one for a paper or a project.
- **Click a node, land on the source**: Every node can anchor to note lines or a PDF page. Clicking it opens the source in the right split pane, scrolls to the exact lines or page, and highlights them.
- **Quote and crop from PDFs**: Open a PDF beside your note to clip passages with clickable page links, or hold `Alt+Drag` (Option on macOS) to crop a figure or equation straight into the note. Click a clipped block to jump back to its page.

## Free with the AI You Already Have — Claude Code, Codex, Ollama and More

- **No extra subscription**: Click **Detect local AI** (it also runs on its own the first time you open Settings) to find **Claude Code**, **Codex CLI**, **Gemini CLI**, **Ollama** or **LM Studio** on this computer and connect with one click. Or bring your own API key (Gemini, Claude, DeepSeek or any OpenAI-compatible endpoint).
- **Least privilege by default**: Claude Code runs scoped to your vault folder. It can read the PDFs and images in your vault, but it cannot run shell commands or write files on its own.
- **Optional cloud research for local CLIs**: With a Verso Cloud token, turn on **Attach Verso Research Cloud MCP** (Settings → Local AI, off by default) to give Claude Code or Codex Verso Cloud's academic search, deep web reading and scanned-PDF parsing for each run. You can also add the same MCP to Claude Code, Codex or any MCP client yourself: Settings → Verso Cloud → **Copy Claude Code command** / **Copy MCP URL**. Each research tool call uses 1 Verso Cloud run.
- **You approve every edit**: In the default review mode, changes arrive as rendered diffs you accept or reject; nothing is rewritten behind your back.

## Zero-Sidebar `@` Inline Editing, Rendered Diffs, Artifacts & Canvas

- **Inline `@` editing**: Type `@` anywhere in a note (English or Chinese) and press `Enter`. A small `✦ Working…` pill tracks that line while you keep writing elsewhere.
- **Rendered collapsible diffs**: The original collapses behind a coral gutter (`▸ Original`), the proposed edit renders live below with one-click `✓ Accept` / `✕ Reject`.
- **Interactive HTML & SVG artifacts (`verso-artifact`)**: Live charts, calculators and quizzes in sandboxed, auto-resizing frames inside notes or Canvas cards.
- **Spatial Canvas orchestration**: Select Canvas cards and ask Verso to fan out grouped layouts, cluster brainstorm notes, or flag contradictions with colored edges.
- **Full English & Chinese UI**: Follows your Obsidian interface language.

## Pricing & Optional Paid Service Disclosure

Verso Inline is **Optional Payment**. Everything above is free with Local AI or your own API key. **Verso Cloud** is an optional zero-setup engine for when you don't want to install a local CLI or manage an API key:

- **Starter Trial (free, 50 `@` runs)**: No account or card. Claimed only when you run your first `@` in Verso Cloud mode or click **Start 50 free runs** in Settings → Verso Cloud.
- **Credit Pack ($5 one-time)**: 1,000 `@` runs that never expire.
- **Pro ($12/month)**: 3,500 `@` runs per month, 1-click `obsidian://verso-auth` activation and hosted research tools (arXiv search, web search, shareable artifacts). Manage or cancel anytime at [Verso Cloud Activate](https://verso-cloud-worker.jerrychaox.workers.dev/activate?src=readme).

## Network Usage & Privacy

- **Zero Background or Local-Mode Telemetry**: The plugin never scans your vault, never phones home on startup, and sends nothing in the background. In **Local AI** and **BYOK** modes it makes no request to Verso servers, apart from feedback you choose to send and, only if you turn it on, the optional Verso Research Cloud MCP below. Local AI detection only checks programs on this computer's PATH and local servers on `127.0.0.1`.
- **User-Initiated Requests Only**: Network requests happen only when you run an `@` directive, a Canvas/PDF action, a Cloud activation check, click **Start 50 free runs**, or send feedback.
- **User-Initiated Feedback**: Only when you open the Feedback window (command palette, Settings, or the `Feedback` button on a failed task) and click **Send feedback** does the plugin send your message, your optional contact handle, and these labels: engine type, plugin version, operating system and language. It goes to `https://verso-cloud-worker.jerrychaox.workers.dev/v1/feedback`. The window shows exactly what will be included; no note content or vault paths are ever attached.
- **Temporary Cloud Quality Traces (7-Day Auto-Purge)**: In **Verso Cloud** mode only, the gateway may keep the short `@` instruction, the AI output and edit-size integer counts (lines and characters of the edited range, never its text) for up to 7 days to debug errors. Vault notes and filenames are never stored in trace tables, and no data is used to train models.
- **External Services Contacted**:
  - In **Verso Cloud** mode: `https://verso-cloud-worker.jerrychaox.workers.dev` (or your configured cloud endpoint).
  - In **BYOK** mode: directly to your chosen provider (`generativelanguage.googleapis.com`, `api.anthropic.com`, or your custom OpenAI-compatible base URL).
  - In **Local MCP** mode: binds locally to `127.0.0.1:27124` by default.
  - Only with **Attach Verso Research Cloud MCP** on (off by default) and a Verso Cloud token: your local Claude Code or Codex also connects to `https://verso-cloud-worker.jerrychaox.workers.dev/mcp` (or your configured cloud endpoint) and sends the research tool requests it chooses to make (search queries, URLs, PDF pages to parse). Turn it off and no such request is made.
  - When you send feedback: `https://verso-cloud-worker.jerrychaox.workers.dev/v1/feedback`.
- **Privacy Policy**: [https://verso-cloud-worker.jerrychaox.workers.dev/privacy](https://verso-cloud-worker.jerrychaox.workers.dev/privacy)

## Installation

### Via Community Plugins
1. Open **Settings → Community plugins → Browse**.
2. Search for **Verso Inline**, click **Install**, and **Enable**.

### Via BRAT
1. Install the **BRAT** community plugin.
2. Add the repository `JerryChaox/verso-inline-ai`.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them in `<YourVault>/.obsidian/plugins/verso-inline-ai/`.
3. Reload Obsidian and enable **Verso Inline** in Community plugins.

## License

This client plugin is distributed under a **Source-Available Proprietary License** (see [LICENSE](./LICENSE)). You may inspect and audit the source code and compile it for personal use, but redistribution, resale, or commercial rebranding is prohibited without written permission.

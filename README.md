# Verso Inline AI

**Document-native `@` inline AI editing inside Obsidian** — zero sidebar chat boxes. Type `@` anywhere in a note, select cards on a Canvas, or highlight a passage in a PDF, and review richly rendered inline diffs, interactive HTML/SVG infographics, and multi-group spatial Canvas layouts right where you work.

## Key Features

- **Zero-Sidebar Inline `@` Editing**: Type `@` directly in your Markdown note (works seamlessly in English and Chinese with or without a trailing space) and press `Enter`. A subtle inline `✦ Working…` indicator tracks progress on that exact line while you keep writing elsewhere.
- **Rendered Collapsible Inline Diffs**: Never read raw Markdown or HTML diffs again. Original content is collapsed by default behind a subtle coral left-gutter bar (`▸ Original` / `▸ 原文`), while the proposed edit renders live below with an emerald left-gutter bar and one-click `✓ Accept` / `✕ Reject` controls.
- **Interactive HTML & SVG Artifacts (`verso-artifact`)**: Embed live charts, pricing prototypes, valuation calculators, and interactive quizzes inside notes or Canvas cards in sandboxed auto-resizing iframes.
- **Spatial Canvas Orchestration**: Select one or more Canvas cards and ask Verso to fan out multi-layer grouped architectures, cluster messy brainstorm notes into labeled groups, audit contradictions with colored edges, or embed interactive widgets right on the board.
- **PDF & Reading View Support**: Highlight text in a PDF or Reading View to trigger `@ Ask Agent` and write linked summaries back to a companion note with page links.
- **Flexible Engines + One-Click Local AI Detection**: Works out of the box with **Verso Cloud Pro** (zero API setup), **Local AI** (click **Detect local AI** to auto-discover **Ollama**, **LM Studio**, **Claude Code**, **Codex CLI**, **Gemini CLI**, or **Pi Agent** with one-click MCP setup and connection testing), or **BYOK** (Gemini, Claude, DeepSeek, or any OpenAI-compatible API). Switch engines anytime right from the status bar.
- **Full English & Chinese UI**: Automatically follows your Obsidian interface language across settings, inline diffs, prompts, menus, and status bar.

## Pricing & Optional Paid Service Disclosure

Verso Inline AI is **Optional Payment**:

- **Free (BYOK & Local MCP)**: All local editor features, rendered inline diffs, Canvas tools, artifacts, BYOK API mode, and the local MCP server are free to use with your own API keys or local agent.
- **Verso Cloud Pro ($20/month, Optional)**: A zero-configuration hosted cloud tier offering unlimited cloud chats, instant 1-click `obsidian://verso-auth` activation, and hosted research tools (arXiv search, web search, PDF vision, and shareable R2 artifacts). Subscriptions are billed via Stripe and can be canceled anytime at [Verso Cloud Activate](https://verso-cloud-worker.jerrychaox.workers.dev/activate).

## Network Usage & Privacy

- **Zero Client-Side Telemetry**: This plugin contains no analytics, tracking scripts, or background vault scanning.
- **User-Initiated Requests Only**: Network requests are sent **only** when you explicitly invoke an `@` directive, Canvas/PDF prompt, or Pro activation check.
- **External Services Contacted**:
  - In **Verso Cloud** mode: `https://verso-cloud-worker.jerrychaox.workers.dev` (or your configured cloud endpoint).
  - In **BYOK** mode: directly to your chosen provider (`generativelanguage.googleapis.com`, `api.anthropic.com`, or your custom OpenAI-compatible base URL).
  - In **Local MCP** mode: binds locally to `127.0.0.1:27124` by default.
- **Privacy Policy**: [https://verso-cloud-worker.jerrychaox.workers.dev/privacy](https://verso-cloud-worker.jerrychaox.workers.dev/privacy)

## Installation

### Via Community Plugins (Once Listed)
1. Open **Settings → Community plugins → Browse**.
2. Search for **Verso Inline AI**, click **Install**, and **Enable**.

### Via BRAT (Early Access)
1. Install the **BRAT** community plugin.
2. Add the repository `JerryChaox/verso-inline-ai`.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them in `<YourVault>/.obsidian/plugins/verso-inline-ai/`.
3. Reload Obsidian and enable **Verso Inline AI** in Community plugins.

## License

This client plugin is distributed under a **Source-Available Proprietary License** (see [LICENSE](./LICENSE)). You may inspect and audit the source code and compile it for personal use, but redistribution, resale, or commercial rebranding is prohibited without written permission.

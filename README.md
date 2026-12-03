# Verso Inline

[![Join Discord](https://img.shields.io/badge/Discord-Join%20Community-5865F2?logo=discord&logoColor=white)](https://discord.gg/Ug6sdzPBsk)

**Document-native `@` inline editing inside Obsidian**, with zero sidebar chat boxes. Type `@` anywhere in a note, select cards on a Canvas, or clip text and figures from a PDF in split-screen, and review rendered inline diffs, interactive HTML/SVG artifacts, and multi-group spatial Canvas layouts right where you work.

## Key Features

- **Zero-Sidebar Inline `@` Editing**: Type `@` directly in your Markdown note (works seamlessly in English and Chinese, with or without a trailing space) and press `Enter`. A subtle inline `✦ Working…` indicator tracks progress on that exact line while you keep writing elsewhere.
- **Rendered Collapsible Inline Diffs**: Never read raw Markdown or HTML diffs again. Original content is collapsed by default behind a subtle coral left-gutter bar (`▸ Original` / `▸ 原文`), while the proposed edit renders live below with an emerald left-gutter bar and one-click `✓ Accept` / `✕ Reject` controls.
- **Split-Screen PDF Linking & Figure Cropping**: Open a PDF beside your Markdown note to clip highlighted passages with clickable page links (`Clip to Note` / `@ Verso`), hold `Alt+Drag` to crop figures or equations directly into your note (`Insert Figure` / `Insert & @`), and click any clipped block or figure to jump back to the exact PDF page.
- **Interactive HTML & SVG Artifacts (`verso-artifact`)**: Embed live charts, pricing prototypes, valuation calculators, and interactive quizzes inside notes or Canvas cards in sandboxed auto-resizing iframes.
- **Spatial Canvas Orchestration**: Select one or more Canvas cards and ask Verso to fan out multi-layer grouped architectures, cluster messy brainstorm notes into labeled groups, audit contradictions with colored edges, or embed interactive widgets right on the board.
- **Flexible Engines + One-Click Local AI Detection**: Starts with **50 free Verso Cloud trial runs** (no account or credit card required), or switch anytime to **Local AI** (click **Detect local AI** to auto-discover **Ollama**, **LM Studio**, **Claude Code**, **Codex CLI**, **Gemini CLI**, or **Pi Agent** with one-click MCP setup) or **BYOK** (Gemini, Claude, DeepSeek, or any OpenAI-compatible API). Switch engines right from the status bar.
- **Full English & Chinese UI**: Automatically follows your Obsidian interface language across settings, inline diffs, prompts, menus, and status bar.

## Pricing & Optional Paid Service Disclosure

Verso Inline is **Optional Payment**:

- **Free Forever (BYOK & Local AI / MCP)**: All local editor features, rendered inline diffs, split-screen PDF linking & cropping, Canvas tools, artifacts, BYOK API mode, and local AI/MCP integrations are free to use with your own API keys or local models.
- **Verso Cloud Starter Trial (Free, 50 `@` runs)**: Zero setup, no account, and no card required. Claimed on demand only when you run your first `@` directive in Verso Cloud mode.
- **Verso Cloud Credit Pack ($5 one-time, Optional)**: 1,000 `@` runs that never expire.
- **Verso Cloud Pro ($12/month, Optional)**: 3,500 `@` runs per month, instant 1-click `obsidian://verso-auth` activation, and hosted research tools (arXiv search, web search, and shareable R2 artifacts). Manage or cancel anytime at [Verso Cloud Activate](https://verso-cloud-worker.jerrychaox.workers.dev/activate).

## Network Usage & Privacy

- **Zero Background or Local-Mode Telemetry**: This plugin never scans your vault, never phones home on startup, and sends zero telemetry when using **Local AI** or **BYOK**.
- **User-Initiated Requests Only**: Network requests are sent **only** when you explicitly invoke an `@` directive, Canvas/PDF action, or Cloud activation check.
- **Temporary Cloud Quality Traces (7-Day Auto-Purge)**: In **Verso Cloud** mode only, the gateway may temporarily retain the short `@` instruction and AI-generated output for up to 7 days to debug errors and improve output quality. Vault notes and filenames are never stored in trace tables, and no data is ever used to train models.
- **External Services Contacted**:
  - In **Verso Cloud** mode: `https://verso-cloud-worker.jerrychaox.workers.dev` (or your configured cloud endpoint).
  - In **BYOK** mode: directly to your chosen provider (`generativelanguage.googleapis.com`, `api.anthropic.com`, or your custom OpenAI-compatible base URL).
  - In **Local MCP** mode: binds locally to `127.0.0.1:27124` by default.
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

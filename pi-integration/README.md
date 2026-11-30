# Pi Agent + Obsidian Verso + Cloudflare Cloud Stack

This setup pairs **Obsidian Verso** (local live Markdown/Canvas editor + MCP server on `:27124`), **Pi Agent (`pi`)** (agent harness with persistent per-note sessions), and **Verso Cloud Worker** (Cloudflare Worker + D1 SQLite usage metering + R2 artifact hosting + Gemini & Claude proxies + private research tools).

---

## 1. Deploy the Cloudflare Worker (`cloud-worker/`)

```bash
cd cloud-worker
npm install

# 1) Create Cloudflare D1 SQLite database & R2 bucket
npx wrangler d1 create verso-usage
npx wrangler r2 bucket create verso-artifacts
# Copy the returned database_id into wrangler.toml

# 2) Initialize D1 tables
npm run db:init:remote

# 3) Configure secrets (stored securely on Cloudflare, never in Obsidian plugin)
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put ADMIN_SECRET
# Optional: npx wrangler secret put TAVILY_API_KEY (falls back to Gemini native google_search grounding)

# 4) Deploy
npm run deploy
```

## 2. Mint a Pro User Token (metered in D1 SQLite)

```bash
curl -X POST https://<your-worker>.workers.dev/v1/admin/tokens \
  -H "Authorization: Bearer <YOUR_ADMIN_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"email": "alice@example.com", "creditsMicrodollars": 5000000}'
```

Export the returned token for Pi Agent:
```bash
export VERSO_CLOUD_URL="https://<your-worker>.workers.dev"
export VERSO_CLOUD_TOKEN="vs_..."
```

## 3. Register Obsidian + Verso Cloud MCP Servers in Pi Agent

```bash
chmod +x pi-integration/setup-pi-verso.sh
./pi-integration/setup-pi-verso.sh
```

Pi Agent now has BOTH:
- **`obsidian-verso`** (local): `verso_read_note`, `verso_edit_note`, `verso_propose_suggestion`, `verso_reply_comment`, `verso_get_style`, `verso_record_style`, `verso_create_artifact`, `verso_search_vault`, `verso_canvas_read`, `verso_canvas_mutate`
- **`verso-cloud`** (Cloudflare Worker): `arxiv_search`, `web_search`, `pdf_vision`, `artifact_publish` (R2), `verso_usage_summary` (D1)

## 4. Route Pi Agent's Gemini / Claude Calls Through Cloudflare for Usage Metering

Add a custom provider in `~/.pi/agent/models.json` pointing `baseUrl` to your worker:
- Gemini endpoint: `https://<your-worker>.workers.dev/v1/gemini/v1beta`
- Claude endpoint: `https://<your-worker>.workers.dev/v1/anthropic`
- API key env var: `VERSO_CLOUD_TOKEN`

Every model turn and tool call is then metered atomically in Cloudflare D1 (`usage_logs` + `users.balance_microdollars`).

## 5. Auto-Wake Pi Agent from Obsidian

Two ways — pick whichever fits your flow:
1. **Direct CLI wakeup from Obsidian Settings** (zero background process):
   Click **"Apply Pi Agent Preset"** in Obsidian → Settings → Verso Inline Agent. Whenever you hit Enter on `@ ...`, Obsidian automatically wakes `pi --print --session-id verso-{{slug}}`.
2. **Always-on Pi Collaborator Daemon**:
   ```bash
   PI_MODEL="google/gemini-2.5-pro" node pi-integration/verso-pi-daemon.mjs
   ```

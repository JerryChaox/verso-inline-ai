#!/usr/bin/env bash
set -euo pipefail

# Register Obsidian Verso (local) + Verso Cloud (Cloudflare Worker) into Pi Agent 1.7+
OBSIDIAN_MCP_URL="${OBSIDIAN_MCP_URL:-http://127.0.0.1:27124/mcp}"
CLOUD_MCP_URL="${VERSO_CLOUD_URL:-}"

if ! command -v pi >/dev/null 2>&1; then
  echo "Error: 'pi' CLI not found in PATH."
  exit 1
fi

echo "1) Registering local Obsidian Verso MCP at $OBSIDIAN_MCP_URL ..."
pi mcp add obsidian-verso \
  --url "$OBSIDIAN_MCP_URL" \
  --exposure direct \
  --description "Obsidian Verso live Markdown & Canvas inline collaboration tools"

if [ -n "$CLOUD_MCP_URL" ]; then
  CLOUD_ENDPOINT="${CLOUD_MCP_URL%/}/mcp"
  echo "2) Registering Verso Cloud MCP at $CLOUD_ENDPOINT (using \$VERSO_CLOUD_TOKEN) ..."
  pi mcp add verso-cloud \
    --url "$CLOUD_ENDPOINT" \
    --bearer-token-env-var VERSO_CLOUD_TOKEN \
    --exposure direct \
    --description "Verso Cloud research tools: arxiv_search, web_search, pdf_vision, artifact_publish (R2), usage summary"
else
  echo "2) Skipped verso-cloud (set VERSO_CLOUD_URL=https://<worker>.workers.dev to register cloud tools)."
fi

echo ""
echo "Done! Current Pi MCP servers:"
pi mcp list || true

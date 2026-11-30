#!/usr/bin/env node
/**
 * Zero-dependency stdio <-> HTTP MCP bridge for Obsidian Verso.
 * Lets any stdio-only MCP host (Claude Desktop, Antigravity, Claude Code, Codex, Cursor, Pi)
 * connect directly to the Obsidian Verso plugin's local HTTP MCP server.
 *
 * Env vars:
 *   VERSO_MCP_URL   (default: http://127.0.0.1:27124/mcp)
 *   VERSO_MCP_TOKEN (optional Bearer token)
 */
import * as readline from "node:readline";

const endpoint = process.env.VERSO_MCP_URL || "http://127.0.0.1:27124/mcp";
const token = process.env.VERSO_MCP_TOKEN || "";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }

  const headers = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(parsed),
    });

    if (res.status === 202 || res.status === 204) return;
    const text = await res.text();
    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  } catch (err) {
    if (parsed.id !== undefined) {
      const errorResp = {
        jsonrpc: "2.0",
        id: parsed.id,
        error: {
          code: -32000,
          message: `Cannot reach Obsidian Verso MCP at ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
      process.stdout.write(`${JSON.stringify(errorResp)}\n`);
    }
  }
});

#!/usr/bin/env node
/**
 * Persistent Pi Agent Collaborator Daemon for Obsidian Verso.
 * Listens on Obsidian Verso's local MCP `verso_wait_for_tasks` long-poll and dispatches
 * each note/canvas review batch to a dedicated persistent Pi Agent session (`verso-<slug>`),
 * using both `obsidian-verso` (local) and `verso-cloud` (Cloudflare Worker) MCP tools.
 *
 * Env vars:
 *   VERSO_MCP_URL       (default: http://127.0.0.1:27124/mcp)
 *   VERSO_MCP_TOKEN     (optional local bearer token)
 *   VERSO_CLOUD_TOKEN   (optional Cloudflare Worker Pro token passed through to Pi)
 *   PI_BIN              (default: pi)
 *   PI_MODEL            (optional, e.g. google/gemini-2.5-pro or anthropic/claude-sonnet-4-20250514)
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";

const MCP_URL = process.env.VERSO_MCP_URL || "http://127.0.0.1:27124/mcp";
const MCP_TOKEN = process.env.VERSO_MCP_TOKEN || "";
const PI_BIN = process.env.PI_BIN || "pi";
const PI_MODEL = process.env.PI_MODEL || "";

let rpcId = 1;

async function mcpRpc(method, params = {}) {
  const headers = { "Content-Type": "application/json" };
  if (MCP_TOKEN) headers["Authorization"] = `Bearer ${MCP_TOKEN}`;
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result;
}

function sessionIdForPath(targetPath) {
  const h = crypto.createHash("sha256").update(targetPath).digest("hex").slice(0, 10);
  return `verso-${h}`;
}

function runPiForTask(targetPath, prompt) {
  return new Promise((resolve) => {
    const sid = sessionIdForPath(targetPath);
    const args = ["--print", "--session-id", sid];
    if (PI_MODEL) {
      args.push("--model", PI_MODEL);
    }
    args.push(prompt);

    console.log(`[verso-pi] Waking Pi session ${sid} for "${targetPath}"...`);
    const child = spawn(PI_BIN, args, {
      stdio: "inherit",
      env: process.env,
    });
    child.on("close", (code) => {
      console.log(`[verso-pi] Session ${sid} exited with code ${code}`);
      resolve();
    });
    child.on("error", (err) => {
      console.error(`[verso-pi] Failed to launch ${PI_BIN}:`, err.message);
      resolve();
    });
  });
}

async function main() {
  console.log(`[verso-pi] Connecting to Obsidian Verso MCP at ${MCP_URL}...`);
  const init = await mcpRpc("initialize");
  console.log(`[verso-pi] Connected to ${init.serverInfo?.name} v${init.serverInfo?.version}`);

  while (true) {
    try {
      const res = await mcpRpc("tools/call", {
        name: "verso_wait_for_tasks",
        arguments: { timeoutSeconds: 30 },
      });
      const text = res.content?.[0]?.text ?? "{}";
      const parsed = JSON.parse(text);
      const tasks = parsed.data?.tasks ?? [];
      for (const task of tasks) {
        await runPiForTask(task.targetPath, task.prompt);
      }
    } catch (err) {
      console.error("[verso-pi] Poll error (retrying in 3s):", err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

main();

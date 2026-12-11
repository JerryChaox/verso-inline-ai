import { VersoSettings } from "../types";

export interface ExecutionRouteSummary {
  bridgeLabel: string;
  modelLabel: string;
  backendName: string;
  isOnDeviceOnly: boolean;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Separates the tool execution bridge (where vault tools run) from the model provider
 * (whether inference stays on-device or calls a vendor-hosted model) so users can verify
 * routing before sending private notes.
 */
export function describeExecutionRoute(
  settings: VersoSettings,
  locale: "en" | "zh" = "en",
): ExecutionRouteSummary {
  const isZh = locale === "zh";
  const local = settings.activeLocalAi;
  const mcpAddr = `${settings.mcpHost || "127.0.0.1"}:${settings.mcpPort || 27124}`;

  if (local === "ollama") {
    const label = settings.activeLocalAiLabel || "Ollama";
    return {
      bridgeLabel: isZh ? "本地内置工具（无外发桥接）" : "Local in-Obsidian tools",
      modelLabel: isZh
        ? `${label} · ${settings.model}（纯本机权重）`
        : `${label} · ${settings.model} (on-device)`,
      backendName: label,
      isOnDeviceOnly: true,
    };
  }

  if (local === "lmstudio") {
    const label = settings.activeLocalAiLabel || "LM Studio";
    return {
      bridgeLabel: isZh ? "本地内置工具（无外发桥接）" : "Local in-Obsidian tools",
      modelLabel: isZh
        ? `${label} · ${settings.model}（纯本机权重）`
        : `${label} · ${settings.model} (on-device)`,
      backendName: label,
      isOnDeviceOnly: true,
    };
  }

  if (local === "claude" || local === "codex" || local === "gemini" || local === "agy" || local === "pi") {
    const cliNames: Record<string, { name: string; enHost: string; zhHost: string }> = {
      claude: {
        name: settings.activeLocalAiLabel || "Claude Code",
        enHost: "hosted by Anthropic",
        zhHost: "经本机调用 Anthropic 托管模型",
      },
      codex: {
        name: settings.activeLocalAiLabel || "Codex CLI",
        enHost: "hosted by OpenAI",
        zhHost: "经本机调用 OpenAI 托管模型",
      },
      gemini: {
        name: settings.activeLocalAiLabel || "Gemini CLI",
        enHost: "hosted by Google",
        zhHost: "经本机调用 Google 托管模型",
      },
      agy: {
        name: settings.activeLocalAiLabel || "Antigravity CLI",
        enHost: "hosted via CLI",
        zhHost: "经本机 CLI 调用托管模型",
      },
      pi: {
        name: settings.activeLocalAiLabel || "Pi Agent",
        enHost: "CLI-configured provider",
        zhHost: "走 CLI 自定义模型",
      },
    };
    const meta = cliNames[local];
    return {
      bridgeLabel: isZh ? `本地 MCP（${mcpAddr}）` : `Local MCP (${mcpAddr})`,
      modelLabel: isZh ? `${meta.name}（${meta.zhHost}）` : `${meta.name} (${meta.enHost})`,
      backendName: meta.name,
      isOnDeviceOnly: false,
    };
  }

  if (settings.engineMode === "external_mcp") {
    return {
      bridgeLabel: isZh ? `本地 MCP（${mcpAddr}）` : `Local MCP (${mcpAddr})`,
      modelLabel: isZh ? "外部 MCP Agent（按 Agent 配置路由）" : "External MCP agent (agent-configured model)",
      backendName: "External MCP",
      isOnDeviceOnly: false,
    };
  }

  if (settings.engineMode === "verso_cloud") {
    return {
      bridgeLabel: isZh ? "本地 Vault + Verso 云端 MCP" : "Local Vault + Verso Cloud MCP",
      modelLabel: isZh ? "Verso Cloud（云端托管）" : "Verso Cloud (hosted)",
      backendName: "Verso Cloud",
      isOnDeviceOnly: false,
    };
  }

  // Builtin BYOK or custom local HTTP endpoint
  if (settings.builtinProvider === "openai" && isLoopbackUrl(settings.apiBaseUrl)) {
    return {
      bridgeLabel: isZh ? "本地内置工具（无外发桥接）" : "Local in-Obsidian tools",
      modelLabel: isZh
        ? `本地端点 · ${settings.model}（纯本机）`
        : `Local endpoint · ${settings.model} (on-device)`,
      backendName: `Local endpoint (${settings.apiBaseUrl})`,
      isOnDeviceOnly: true,
    };
  }

  const providerLabel =
    settings.builtinProvider === "anthropic"
      ? "Anthropic"
      : settings.builtinProvider === "gemini"
        ? "Google Gemini"
        : "OpenAI-compatible";

  return {
    bridgeLabel: isZh ? "本地内置工具" : "Local in-Obsidian tools",
    modelLabel: isZh
      ? `自有 API · ${providerLabel} / ${settings.model}（托管模型）`
      : `BYOK · ${providerLabel} / ${settings.model} (hosted)`,
    backendName: `${providerLabel} (${settings.model})`,
    isOnDeviceOnly: false,
  };
}

/**
 * Formats an explicit, backend-naming error when a configured local endpoint is offline or unreachable.
 * Reassures the user that the note stayed untouched and Verso did not silently fall back to Verso Cloud.
 */
export function formatBackendRequestError(options: {
  settings: VersoSettings;
  isCloud: boolean;
  endpointUrl: string;
  errOrStatus: unknown;
  locale?: "en" | "zh";
}): string {
  const { settings, isCloud, endpointUrl, errOrStatus, locale = "en" } = options;
  const route = describeExecutionRoute(settings, locale);
  const rawDetail =
    errOrStatus instanceof Error
      ? errOrStatus.message
      : typeof errOrStatus === "number"
        ? `HTTP ${errOrStatus}`
        : typeof errOrStatus === "string" && errOrStatus
          ? errOrStatus
          : "connection failed";

  if (!isCloud && isLoopbackUrl(endpointUrl)) {
    const hostDisplay = (() => {
      try {
        return new URL(endpointUrl).origin;
      } catch {
        return endpointUrl;
      }
    })();
    if (locale === "zh") {
      return `${route.backendName}（${hostDisplay}）离线或无法连接（${rawDetail}）。笔记未作任何修改，也不会自动切换至 Verso Cloud。`;
    }
    return `${route.backendName} (${hostDisplay}) is offline or unreachable (${rawDetail}). Note left unchanged; no cloud fallback occurred.`;
  }

  if (locale === "zh") {
    return `${route.backendName} 请求失败（${rawDetail}）。`;
  }
  return `${route.backendName} request failed (${rawDetail}).`;
}

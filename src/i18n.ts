export type VersoLocale = "en" | "zh";

let localeOverride: VersoLocale | null = null;

export function setLocaleOverrideForTest(locale: VersoLocale | null): void {
  localeOverride = locale;
}

export function getLocale(): VersoLocale {
  if (localeOverride) return localeOverride;
  try {
    if (typeof window !== "undefined") {
      const stored = window.localStorage?.getItem("language");
      if (stored) {
        return stored.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
      const momentLocale = (
        window as unknown as { moment?: { locale?: () => string } }
      ).moment?.locale?.();
      if (momentLocale) {
        return momentLocale.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
      if (typeof navigator !== "undefined" && navigator.language) {
        return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
      }
    }
  } catch {
    // Fallback to English in headless or test environments.
  }
  return "en";
}

export function isZhLocale(): boolean {
  return getLocale() === "zh";
}

const MESSAGES = {
  en: {
    // Settings headings & tabs
    headingAiEngine: "AI engine",
    headingWriting: "Writing preferences",
    tabCloud: "Cloud",
    tabLocal: "Local AI",
    tabAdvanced: "Custom / Advanced",

    // Cloud tab
    cloudAccountName: "Verso Cloud (zero config)",
    cloudStatusUnlimited: "✓ {email} · Cloud Pro",
    cloudStatusRuns: "✓ {label} · {runs} @ runs left",
    cloudStatusTrialReady: "50 free @ runs included. Type @ in any note to start immediately, or top up anytime.",
    cloudStatusBalance: "✓ {email} · ${balance} remaining",
    cloudStatusConnected: "✓ {email} · Connected",
    cloudSignInDesc: "50 free @ runs included on first use. Top up ($5 / 1,000 runs) or go Pro ($12/mo / 3,500 runs) anytime.",
    btnActivateBrowser: "Top up / Upgrade ↗",
    btnActivate: "Activate",
    btnRefresh: "Refresh",
    btnSignOut: "Sign Out",
    btnInUse: "✓ Active",
    btnUse: "Use",
    btnSwitchUse: "Switch to this",
    proTokenName: "Activation Token",
    proTokenMissing: "Paste your vs_... token first.",
    modelName: "Model",
    modelDesc: "Choose which model handles your @ requests.",
    noticeTrialActivated: "✓ 50 free Verso Cloud runs activated.",
    statusCloudRuns: "✦ Verso Cloud · {runs} left",
    statusCloudTrialReady: "✦ Verso Cloud · 50 free",
    quotaTrialTitle: "You've used all 50 free runs",
    quotaTrialDesc: "Keep using Verso Cloud with zero setup, or switch to your own local AI for free.",
    quotaPaidTitle: "Verso Cloud runs used up",
    quotaPaidDesc: "Add more runs to continue in the cloud, or switch to a local AI for free.",
    quotaCloudCardTitle: "Continue with Verso Cloud",
    quotaCloudCardMeta: "$5 for 1,000 runs (never expires) or $12/mo for 3,500 runs.",
    quotaBtnTopUp: "Top up / Upgrade ↗",
    quotaLocalCardTitle: "Use Local AI (Free)",
    quotaLocalCardMeta: "Connect Ollama, LM Studio, Claude Code, Codex, or your own API key.",
    quotaBtnLocal: "Switch to Local AI",

    // Writing preferences
    reviewEditsName: "Review edits before applying",
    reviewEditsDesc:
      "When on, edits show an inline Accept / Reject diff card; when off, edits apply directly (Cmd+Z undoable).",
    styleGuideName: "Style guide note",
    styleGuideDesc: "Vault note where your tone and formatting preferences are stored.",

    // Local AI tab
    localIdleTitle: "Use a local LLM or AI CLI already on your machine",
    localIdleDesc:
      "Detects Ollama / LM Studio and Antigravity (agy) / Claude Code / Codex / Gemini CLI / Pi. Scanning only runs when you click the button—never silently in the background.",
    btnDetectLocal: "Detect local AI",
    btnRescan: "Re-scan",
    scanningHttp: "Checking local model servers (11434 / 1234)…",
    scanningCli: "Checking installed AI Agent CLIs…",
    scanSummary: "Found {http} local model server(s) and {cli} CLI agent(s)",
    localGroupHttp: "Local model servers (HTTP direct · no shell access)",
    localGroupCli: "Local AI agents (one-click via local MCP :27124)",
    statusNotRunning: "Not running",
    statusNotInstalled: "Not installed",
    statusNoModels: "No models pulled",
    btnConnect: "Connect",
    btnConnected: "✓ Connected",
    btnTestConn: "Test connection",
    btnTesting: "Testing…",
    bannerLocalLlmActive: "✓ Active: {name} ({model}) — direct local HTTP, no MCP required.",
    bannerLocalCliActive:
      "✓ Local MCP (:{port}) running & linked with {name}. Type @ in any note to run.",
    testOkLlm: "✓ Connected ({ms}ms · {count} models)",
    testOkCli: "✓ Connected ({ms}ms · MCP + {version})",
    testFail: "✕ Failed: {reason}",

    // Advanced tab
    byokName: "Own API Key (BYOK)",
    byokDesc: "Connect directly to OpenAI, DeepSeek, Gemini, Claude, or any compatible endpoint.",
    apiKeyName: "API Key",
    apiKeyPlaceholder: "Paste API key…",
    baseUrlName: "Custom Base URL (optional)",
    mcpServerName: "Local MCP server",
    mcpRunningAt: "Listening at {url}",
    mcpStopped: "Stopped",
    wakeupModeName: "External wakeup mode",
    wakeupWaitForTasks: "MCP Long-Poll (wait_for_tasks)",
    wakeupCli: "CLI Command (auto-spawn)",
    wakeupWebhook: "Webhook",
    cliTemplateName: "CLI command template",
    webhookUrlName: "Webhook URL",
    customCloudUrlName: "Custom Cloud URL",

    // Status bar & quick switcher
    statusWorking: "✦ Working ({count})…",
    statusCloudUnlimited: "✦ Cloud Pro",
    statusCloudDefault: "✦ Cloud",
    statusByok: "✦ BYOK ({model})",
    statusSwitchTitle: "Switch AI engine",
    statusOpenSettings: "Detect local AI / Settings…",

    // Commands & Notices
    cmdAskAgent: "@ Ask AI Agent (active note, selection, Canvas, or PDF)",
    cmdAcceptAll: "Accept all pending suggestions in current note",
    cmdRejectAll: "Reject all pending suggestions in current note",
    noticeSent: "Sent to AI Agent",
    noticeAccepted: "Accepted {count} suggestion(s).",
    noticeRejected: "Rejected {count} suggestion(s).",
    noticeMissingToken: "Pro activation link is missing a token.",
    noticeActivateFailed: "Pro activation failed (HTTP {status}). Check your token.",
    noticeActivateOkUnlimited: "✓ Pro Unlimited activated ({email})",
    noticeActivateOkBalance: "✓ Pro activated ({email} · ${balance} balance)",
    noticeActivateError: "Pro activation error: {error}",
    noticeSignedOut: "Signed out of Cloud.",
    noticeMcpBindFail: "Local MCP failed to bind :{port}: {error}",
    noticeConnectOk: "Connected {name} via local MCP (:{port}).",
    noticeConnectWarn: "Switched to {name}, but automatic MCP registration reported: {detail}",
    noticeLocalLlmSwitched: "Switched to {name} ({model}).",
    noticeNeedCloudToken: "Activate Cloud Pro in settings or switch to a local AI first.",
    noticeNeedApiKey: "Set an API key in settings or switch to a local AI first.",
    noticeCliError: "Local CLI ({name}) failed: {error}",
    noticeCliHotHandover: "Handed task to already-connected MCP session.",
    noticeNoMcpClient: "Queued for your MCP agent, but no client has connected to :{port} yet. Ask it to call verso_wait_for_tasks.",
    cliFinishedWithoutReply: "Agent finished without replying: {output}",
    progressWaitingMcp: "Waiting for MCP agent…",
    progressMcpPickedUp: "MCP agent picked it up…",
    inlineErrorRetry: "Retry",
    inlineErrorDismiss: "Dismiss",
    errorInterruptedByRestart: "Interrupted when Obsidian restarted. Click Retry to run it again.",

    // Inline editor & diff
    inlineDraftHint: "↵ send to agent · esc cancel",
    inlineAwaitingTitle: "✦ AI Agent · Awaiting your reply",
    inlineReplyPlaceholder: "Reply to agent…",
    inlineReplyBtn: "Reply",
    inlineResolveBtn: "Resolve",
    diffDefaultTitle: "✦ Proposed edit",
    diffAccept: "✓ Accept",
    diffReject: "✕ Reject",
    diffOriginal: "Original",
    diffExpandOriginal: "Expand original ({count} lines)",
    diffAdded: "Proposed Preview",

    // Prompt modal & context menus
    modalPlaceholder: "@ Ask what to research, edit, visualize, or connect…",
    modalSuggestionDiff: "Suggestion Diff",
    modalDirectEdit: "Direct Edit",
    modalCanvasHint: "Agent will read selected cards and update the canvas directly.",
    modalCancel: "Cancel",
    modalSend: "Send ↵",
    menuAskSelection: "@ Verso (selection)",
    menuAskNote: "@ Verso",
    menuAskCard: "@ Verso (this card)",
    menuAskCards: "@ Verso ({count} cards)",
    menuAskEdge: "@ Verso (this edge)",
    menuAskItems: "@ Verso ({count} items)",
    menuGenerateMap: "✦ Generate Interactive Map",
    cmdGenerateMap: "Generate interactive map (link note lines & PDF pages)",
    mapHint: "Click any block to highlight its source lines or PDF page on the right.",
    mapNoAnchors: "No linked source anchors on this node.",
    mapFileNotFound: "Verso Map: file not found ({file})",
    mapNeedActiveNote: "Open a Markdown note or PDF first to generate an interactive map.",
    floatingAskBtn: "@ Verso",
    floatingClipPdfBtn: "Clip to Note",
    pdfBtnClipFigure: "Insert Figure",
    pdfBtnAskFigure: "Insert & @",
    pdfCropModeOn: "PDF figure crop active: drag a box over any chart or equation.",
    pdfCropModeOff: "PDF figure crop cancelled.",
    pdfClippedToNote: "Clipped p.{page} quote to {note} with bidirectional link.",
    pdfFigureClipped: "Inserted p.{page} figure into {note} with bidirectional link.",
    pdfJumpBackHint: "Double-click to jump back to note",
    cmdCropPdfFigure: "Crop PDF figure/equation into active note (or Alt+Drag in PDF)",
    ctxMarkdownSelection: "Markdown Selection · {name}",
    ctxMarkdownNote: "Markdown Note · {name}",
    ctxCanvasCard: "Canvas Card · {name}",
    ctxCanvasSelection: "Canvas Selection · {count} cards",
    ctxCanvasEdge: "Canvas Edge · {name}",
    ctxPdfSelection: "PDF Selection · {name}",
    ctxReadingSelection: "Reading Selection · {name}",
    ctxFiles: "Vault Files ({count})",

    // Tool progress labels
    toolReadNote: "Reading note…",
    toolGetStyle: "Checking style…",
    toolRecordStyle: "Saving style…",
    toolEditNote: "Writing…",
    toolProposeSuggestion: "Preparing diff…",
    toolReviewSuggestion: "Updating diff…",
    toolFinishing: "Finishing…",
    toolReplying: "Replying…",
    toolCreateArtifact: "Drawing diagram…",
    toolSearchVault: "Searching vault…",
    toolReadCanvas: "Reading canvas…",
    toolUpdateCanvas: "Updating canvas…",
    toolSearchArxiv: "Searching arXiv…",
    toolSearchAcademic: "Searching academic papers…",
    toolSearchWeb: "Searching web…",
    toolFetchWeb: "Reading web page…",
    toolPdfVision: "Reading figure…",
    toolPublishArtifact: "Publishing diagram…",
    toolWorking: "Working…",
    // Community & Support
    headingCommunity: "Community & Support",
    communityName: "Discord & Issue Tracker",
    communityDesc: "Get setup help, share workflows, or report bugs.",
    btnJoinDiscord: "Join Discord",
    btnGithubIssues: "GitHub Issues",
    routeBridgePrefix: "Bridge",
    routeModelPrefix: "Model",
  },
  zh: {
    // Settings headings & tabs
    headingAiEngine: "AI 引擎",
    headingWriting: "写作偏好",
    tabCloud: "云端 Pro",
    tabLocal: "本机 AI",
    tabAdvanced: "自定义 / 高级",

    // Cloud tab
    cloudAccountName: "Verso Cloud（零配置）",
    cloudStatusUnlimited: "✓ {email} · 云端 Pro",
    cloudStatusRuns: "✓ {label} · 剩余 {runs} 次 @ 额度",
    cloudStatusTrialReady: "自带 50 次免费试用，直接在任意笔记敲 @ 即可开始，也可以随时充值。",
    cloudStatusBalance: "✓ {email} · 余额 ${balance}",
    cloudStatusConnected: "✓ {email} · 已连接",
    cloudSignInDesc: "首次敲 @ 自动送 50 次免费额度；后续可按次充值（$5 / 1,000 次）或订阅 Pro（$12/月 / 3,500 次）。",
    btnActivateBrowser: "充值 / 升级 ↗",
    btnActivate: "激活",
    btnRefresh: "刷新",
    btnSignOut: "退出登录",
    btnInUse: "✓ 使用中",
    btnUse: "使用",
    btnSwitchUse: "切换使用",
    proTokenName: "激活码 Token",
    proTokenMissing: "请先粘贴 vs_... Token。",
    modelName: "默认模型",
    modelDesc: "选择处理 @ 指令的默认模型。",
    noticeTrialActivated: "✓ 已自动领取 50 次免费试用额度。",
    statusCloudRuns: "✦ Verso Cloud · 剩 {runs} 次",
    statusCloudTrialReady: "✦ Verso Cloud · 50 次试用",
    quotaTrialTitle: "50 次免费试用已用完",
    quotaTrialDesc: "可以继续充值使用零配置云端，也可以一键切回本机免费 AI。",
    quotaPaidTitle: "云端额度已用完",
    quotaPaidDesc: "充值后即可继续使用云端，也可以随时切换到本机免费 AI。",
    quotaCloudCardTitle: "继续使用 Verso Cloud",
    quotaCloudCardMeta: "$5 充值包（1,000 次，永不过期）或 $12/月 Pro（3,500 次/月）。",
    quotaBtnTopUp: "前往充值 / 升级 ↗",
    quotaLocalCardTitle: "切换本机免费 AI",
    quotaLocalCardMeta: "一键接入 Ollama、LM Studio、Claude Code、Codex 或自有 API Key。",
    quotaBtnLocal: "切换到本机 AI",

    // Writing preferences
    reviewEditsName: "应用前预览差异（Accept / Reject）",
    reviewEditsDesc: "开启后修改先以行内渲染 Diff 展示；关闭后直接写入正文（支持 Cmd+Z 撤销）。",
    styleGuideName: "写作风格笔记",
    styleGuideDesc: "用于记录你的语气和排版偏好的库内笔记路径。",

    // Local AI tab
    localIdleTitle: "使用你本机已有的大模型或 AI Agent",
    localIdleDesc:
      "支持自动发现 Ollama / LM Studio，以及 Antigravity (agy) / Claude Code / Codex / Gemini CLI / Pi。仅在你点击按钮时执行本地检测，绝不在后台静默扫描。",
    btnDetectLocal: "检测本机 AI",
    btnRescan: "重新检测",
    scanningHttp: "正在检测本机模型端口 (11434 / 1234)…",
    scanningCli: "正在检查本机已安装的 AI Agent CLI…",
    scanSummary: "已发现 {http} 个本地模型服务、{cli} 个 CLI Agent",
    localGroupHttp: "本机模型服务（HTTP 直连 · 零终端权限）",
    localGroupCli: "本机 AI Agent（通过本地 MCP :27124 一键联动）",
    statusNotRunning: "未运行",
    statusNotInstalled: "未安装",
    statusNoModels: "暂无已下载模型",
    btnConnect: "一键接入",
    btnConnected: "✓ 已接入",
    btnTestConn: "测试连通",
    btnTesting: "检测中…",
    bannerLocalLlmActive: "✓ 已切换至 {name}（{model}），HTTP 直连无需开启 MCP。",
    bannerLocalCliActive: "✓ 本地 MCP (:{port}) 已就绪并关联 {name}，在笔记中输入 @ 即可调用。",
    testOkLlm: "✓ 连通正常（{ms}ms · {count} 个模型）",
    testOkCli: "✓ 连通正常（{ms}ms · MCP + {version}）",
    testFail: "✕ 检测失败：{reason}",

    // Advanced tab
    byokName: "自定义 API Key（BYOK）",
    byokDesc: "直连 OpenAI / DeepSeek / Gemini / Claude 或任意兼容接口。",
    apiKeyName: "API Key",
    apiKeyPlaceholder: "粘贴 API Key…",
    baseUrlName: "自定义 Base URL（可选）",
    mcpServerName: "本地 MCP 服务",
    mcpRunningAt: "监听中：{url}",
    mcpStopped: "已停止",
    wakeupModeName: "外部 Agent 唤醒方式",
    wakeupWaitForTasks: "MCP 长轮询 (wait_for_tasks)",
    wakeupCli: "CLI 命令自动拉起",
    wakeupWebhook: "Webhook 推送",
    cliTemplateName: "CLI 命令模板",
    webhookUrlName: "Webhook 地址",
    customCloudUrlName: "自定义云端服务地址",

    // Status bar & quick switcher
    statusWorking: "✦ 处理中 ({count})…",
    statusCloudUnlimited: "✦ 云端 Pro",
    statusCloudDefault: "✦ 云端",
    statusByok: "✦ 自定义 Key ({model})",
    statusSwitchTitle: "快速切换 AI 引擎",
    statusOpenSettings: "检测本机 AI / 打开设置…",

    // Commands & Notices
    cmdAskAgent: "@ 呼出 AI 助手（当前笔记、选中内容、Canvas 或 PDF）",
    cmdAcceptAll: "接受当前笔记中的全部待审建议",
    cmdRejectAll: "拒绝当前笔记中的全部待审建议",
    noticeSent: "已发送给 AI 助手",
    noticeAccepted: "已接受 {count} 条修改建议。",
    noticeRejected: "已拒绝 {count} 条修改建议。",
    noticeMissingToken: "激活链接中缺少 Token。",
    noticeActivateFailed: "激活失败（HTTP {status}），请检查 Token。",
    noticeActivateOkUnlimited: "✓ 云端无限量 Pro 已激活（{email}）",
    noticeActivateOkBalance: "✓ Pro 已激活（{email} · 余额 ${balance}）",
    noticeActivateError: "激活出错：{error}",
    noticeSignedOut: "已退出云端账号。",
    noticeMcpBindFail: "本地 MCP 监听 :{port} 失败：{error}",
    noticeConnectOk: "已通过本地 MCP (:{port}) 接入 {name}。",
    noticeConnectWarn: "已切换至 {name}，但自动写入 MCP 配置时返回提示：{detail}",
    noticeLocalLlmSwitched: "已切换至 {name}（{model}）。",
    noticeNeedCloudToken: "请先在设置中激活云端 Pro，或切换使用本机 AI。",
    noticeNeedApiKey: "请先在设置中填写 API Key，或切换使用本机 AI。",
    noticeCliError: "本机 CLI（{name}）执行失败：{error}",
    noticeCliHotHandover: "已直接交给当前已连接的 MCP 会话处理。",
    noticeNoMcpClient: "已排队等待 MCP 客户端，但 :{port} 上还没有客户端连接。请让你的 Agent 调用 verso_wait_for_tasks。",
    cliFinishedWithoutReply: "Agent 已结束但没有回复：{output}",
    progressWaitingMcp: "等待 MCP 客户端…",
    progressMcpPickedUp: "MCP 客户端已接手…",
    inlineErrorRetry: "重试",
    inlineErrorDismiss: "关闭",
    errorInterruptedByRestart: "上次运行因 Obsidian 重启而中断，点击「重试」重新运行。",

    // Inline editor & diff
    inlineDraftHint: "↵ 发送给 AI · esc 取消",
    inlineAwaitingTitle: "✦ AI 助手 · 等待你的回复",
    inlineReplyPlaceholder: "回复 AI…",
    inlineReplyBtn: "回复",
    inlineResolveBtn: "完成",
    diffDefaultTitle: "✦ 建议修改",
    diffAccept: "✓ 接受",
    diffReject: "✕ 拒绝",
    diffOriginal: "原文",
    diffExpandOriginal: "展开原文（共 {count} 行）",
    diffAdded: "新增渲染预览",

    // Prompt modal & context menus
    modalPlaceholder: "@ 告诉 AI 你想调研、改写、画图或整理什么…",
    modalSuggestionDiff: "建议 Diff",
    modalDirectEdit: "直接写入",
    modalCanvasHint: "AI 将读取选中卡片并直接更新画布。",
    modalCancel: "取消",
    modalSend: "发送 ↵",
    menuAskSelection: "@ Verso（选中内容）",
    menuAskNote: "@ Verso",
    menuAskCard: "@ Verso（此卡片）",
    menuAskCards: "@ Verso（已选 {count} 张卡片）",
    menuAskEdge: "@ Verso（此连线）",
    menuAskItems: "@ Verso（已选 {count} 项）",
    menuGenerateMap: "✦ 生成交互图谱",
    cmdGenerateMap: "生成交互图谱（自动关联笔记行号与 PDF 页码）",
    mapHint: "点击任意节点，右侧分屏定位并高亮对应笔记行或 PDF 原页。",
    mapNoAnchors: "该节点暂未绑定原文锚点。",
    mapFileNotFound: "Verso Map：未找到文件（{file}）",
    mapNeedActiveNote: "请先打开一篇 Markdown 笔记或 PDF 再生成交互图谱。",
    floatingAskBtn: "@ Verso",
    floatingClipPdfBtn: "摘录到笔记",
    pdfBtnClipFigure: "贴入笔记",
    pdfBtnAskFigure: "贴入并 @",
    pdfCropModeOn: "已开启 PDF 框选模式：在图表或公式上拖拽框选即可。",
    pdfCropModeOff: "已退出 PDF 框选模式。",
    pdfClippedToNote: "已将第 {page} 页摘录写入 {note}（带双向页码回链）。",
    pdfFigureClipped: "已将第 {page} 页图表贴入 {note}（带双向页码回链）。",
    pdfJumpBackHint: "双击跳回对应笔记位置",
    cmdCropPdfFigure: "框选 PDF 图表/公式贴入笔记（或在 PDF 内按住 Option 拖拽）",
    ctxMarkdownSelection: "选中内容 · {name}",
    ctxMarkdownNote: "当前笔记 · {name}",
    ctxCanvasCard: "画布卡片 · {name}",
    ctxCanvasSelection: "画布多选 · {count} 张卡片",
    ctxCanvasEdge: "画布连线 · {name}",
    ctxPdfSelection: "PDF 选中内容 · {name}",
    ctxReadingSelection: "阅读视图选中 · {name}",
    ctxFiles: "库内文件（{count} 项）",

    // Tool progress labels
    toolReadNote: "正在阅读笔记…",
    toolGetStyle: "正在检查写作风格…",
    toolRecordStyle: "正在记住风格偏好…",
    toolEditNote: "正在写入内容…",
    toolProposeSuggestion: "正在生成对比预览…",
    toolReviewSuggestion: "正在更新对比…",
    toolFinishing: "正在收尾…",
    toolReplying: "正在回复…",
    toolCreateArtifact: "正在绘制交互图表…",
    toolSearchVault: "正在检索笔记库…",
    toolReadCanvas: "正在读取画布…",
    toolUpdateCanvas: "正在更新画布…",
    toolSearchArxiv: "正在检索 arXiv 论文…",
    toolSearchAcademic: "正在检索学术文献…",
    toolSearchWeb: "正在联网检索…",
    toolFetchWeb: "正在读取网页内容…",
    toolPdfVision: "正在解析图表…",
    toolPublishArtifact: "正在发布图表…",
    toolWorking: "正在处理…",
    // Community & Support
    headingCommunity: "社区与反馈",
    communityName: "Discord 交流群与问题反馈",
    communityDesc: "获取配置帮助、分享工作流，或反馈 Bug 与建议。",
    btnJoinDiscord: "加入 Discord",
    btnGithubIssues: "GitHub Issues",
    routeBridgePrefix: "工具桥接",
    routeModelPrefix: "模型去向",
  },
} as const;

export type MessageKey = keyof typeof MESSAGES.en;

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const dict = MESSAGES[getLocale()] ?? MESSAGES.en;
  let text: string = dict[key] ?? MESSAGES.en[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
    }
  }
  return text;
}

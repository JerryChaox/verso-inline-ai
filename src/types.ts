export type EngineMode = "verso_cloud" | "builtin" | "external_mcp";
export type WriteMode = "suggestion" | "direct";
export type BuiltinProvider = "gemini" | "openai" | "anthropic";
export type WakeupMode = "wait_for_tasks" | "cli" | "webhook";
export type TargetKind = "markdown" | "canvas" | "pdf" | "files";
export type LocalAiKind = "none" | "ollama" | "lmstudio" | "agy" | "claude" | "codex" | "gemini" | "pi";

export interface DetectedHttpService {
  id: "ollama" | "lmstudio";
  name: string;
  baseUrl: string;
  apiBaseUrl: string;
  available: boolean;
  models: string[];
}

export interface DetectedCliAgent {
  id: "agy" | "claude" | "codex" | "gemini" | "pi";
  name: string;
  bin: string;
  path: string;
  installed: boolean;
  /** First line of `--version`; tells apart an old copy picked from PATH (e.g. npm next to a desktop app). */
  version?: string;
}

export interface LocalScanResult {
  scannedAt: number;
  httpServices: DetectedHttpService[];
  cliAgents: DetectedCliAgent[];
}

export const DEFAULT_VERSO_CLOUD_URL = "https://verso-cloud-worker.jerrychaox.workers.dev";

export interface TaskTarget {
  kind: TargetKind;
  /** Primary editable file path in the vault (.md or .canvas). For PDF/files, points to target/companion note. */
  path: string;
  /** Exact inline directive text (e.g. "@ add references") or selected snippet. */
  anchorText?: string;
  /** Optional 0-based line hint in markdown. */
  lineNumber?: number;
  /** Selected canvas node IDs when triggered from Canvas. */
  selectedNodeIds?: string[];
  /** Selected canvas edge IDs when triggered from Canvas. */
  selectedEdgeIds?: string[];
  /** Source PDF path when triggered from PDF viewer. */
  sourcePdfPath?: string;
  /** 1-based PDF page number when triggered from PDF viewer. */
  pdfPage?: number;
  /** Optional PDF++ compatible rect coordinates ("x1,y1,x2,y2"). */
  pdfRect?: string;
  /** Optional vault-relative path to cropped PNG figure from PDF viewer. */
  pdfClipImagePath?: string;
  /** Selected file/folder paths when triggered from File Explorer. */
  filePaths?: string[];
  /** Optional per-task write mode override. */
  writeMode?: WriteMode;
}

export interface ThreadMessage {
  id: string;
  author: "human" | "ai";
  text: string;
  createdAt: number;
}

export type ThreadStatus = "working" | "open" | "awaiting_human" | "resolved";

export interface CommentThread {
  id: string;
  target: TaskTarget;
  status: ThreadStatus;
  /** Short live progress label shown right inside the inline working pill (e.g. "Searching arXiv…"). */
  progressLabel?: string;
  /** Why the last run failed; shown inline on "open" threads until retried or dismissed. */
  lastError?: string;
  messages: ThreadMessage[];
  createdAt: number;
  updatedAt: number;
}

export type SuggestionStatus = "pending" | "accepted" | "rejected";

export interface PendingSuggestion {
  id: string;
  notePath: string;
  commentId?: string;
  mode?: "replace" | "append";
  targetText: string;
  replacementText: string;
  rationale?: string;
  /** Show the replaced original up front: the change rewrites the user's own text, not just the @ line. */
  expandOriginal?: boolean;
  status: SuggestionStatus;
  createdAt: number;
}

export type ActivityStatus = "queued" | "running" | "done" | "error" | "awaiting_human" | "info";

export interface ActivityEntry {
  id: string;
  timestamp: number;
  targetPath: string;
  commentId?: string;
  summary: string;
  status: ActivityStatus;
}

export interface VersoSettings {
  engineMode: EngineMode;
  defaultWriteMode: WriteMode;
  triggerPrefix: string;
  styleNotePath: string;
  artifactFolder: string;
  companionNoteFolder: string;
  builtinProvider: BuiltinProvider;
  apiKey: string;
  apiBaseUrl: string;
  model: string;
  maxAgentSteps: number;
  mcpEnabled: boolean;
  mcpHost: string;
  mcpPort: number;
  mcpAuthToken: string;
  wakeupMode: WakeupMode;
  cliCommandTemplate: string;
  webhookUrl: string;
  cloudWorkerUrl: string;
  cloudToken: string;
  preferPiAgentOnCloud: boolean;
  /** Opt-in: also mount the Verso Cloud research MCP (paid) into local Claude Code / Codex runs. */
  attachCloudResearchMcp: boolean;
  cachedUserEmail: string;
  cachedPlan: string;
  cachedBalanceUsd: number | null;
  cachedRunsRemaining: number | null;
  cachedUserId: string;
  installId: string;
  trialClaimed: boolean;
  activeLocalAi: LocalAiKind;
  activeLocalAiLabel: string;
  ollamaBaseUrl: string;
  lmStudioBaseUrl: string;
  lastLocalScan: LocalScanResult | null;
  /** Local-only counters for the one-time feedback hint; never sent anywhere. */
  completedSuccessCount: number;
  feedbackPromptShown: boolean;
  /** The one-time first-install Notice; existing installs count as shown. */
  onboardingShown: boolean;
}

export interface PersistedData {
  settings: Partial<VersoSettings>;
  threads: CommentThread[];
  suggestions: PendingSuggestion[];
  activities: ActivityEntry[];
}

export const DEFAULT_SETTINGS: VersoSettings = {
  engineMode: "verso_cloud",
  defaultWriteMode: "suggestion",
  triggerPrefix: "@",
  styleNotePath: "_ai/style.md",
  artifactFolder: "attachments/verso-artifacts",
  companionNoteFolder: "_ai/pdf-notes",
  builtinProvider: "openai",
  apiKey: "",
  apiBaseUrl: "",
  model: "verso-cloud",
  maxAgentSteps: 20,
  mcpEnabled: true,
  mcpHost: "127.0.0.1",
  mcpPort: 27124,
  mcpAuthToken: "",
  wakeupMode: "wait_for_tasks",
  cliCommandTemplate: '/opt/homebrew/bin/pi --print --session-id "verso-{{slug}}" --model "{{model}}" "{{prompt}}"',
  webhookUrl: "",
  cloudWorkerUrl: DEFAULT_VERSO_CLOUD_URL,
  cloudToken: "",
  preferPiAgentOnCloud: false,
  attachCloudResearchMcp: false,
  cachedUserEmail: "",
  cachedPlan: "",
  cachedBalanceUsd: null,
  cachedRunsRemaining: null,
  cachedUserId: "",
  installId: "",
  trialClaimed: false,
  activeLocalAi: "none",
  activeLocalAiLabel: "",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  lmStudioBaseUrl: "http://127.0.0.1:1234",
  lastLocalScan: null,
  completedSuccessCount: 0,
  feedbackPromptShown: false,
  onboardingShown: false,
};

export interface JsonSchemaProperty {
  type?: string;
  description?: string;
  enum?: string[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  statusLabel?: { en: string; zh: string };
  inputSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required?: string[];
  };
}

export interface ToolCallResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  note?: string;
}

export interface CanvasNode {
  id: string;
  type: "text" | "file" | "link" | "group";
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  file?: string;
  subpath?: string;
  url?: string;
  label?: string;
}

export interface CanvasEdge {
  id: string;
  fromNode: string;
  fromSide?: "top" | "right" | "bottom" | "left";
  fromEnd?: "none" | "arrow";
  toNode: string;
  toSide?: "top" | "right" | "bottom" | "left";
  toEnd?: "none" | "arrow";
  color?: string;
  label?: string;
}

export interface CanvasDocument {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

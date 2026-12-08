import type { VersoSettings } from "../types";

export type FeedbackSentiment = "love" | "issue" | "idea";

export const FEEDBACK_MAX_MESSAGE = 2000;
export const FEEDBACK_MAX_CONTACT = 120;
export const DISCORD_INVITE_URL = "https://discord.gg/Ug6sdzPBsk";
/** Local wins (accepted diffs, finished tasks) before the one-time "send feedback" hint. */
export const FEEDBACK_PROMPT_AFTER_SUCCESSES = 3;

/** The only metadata sent with a message; shown verbatim in the Feedback window before sending. */
export interface FeedbackEnvironment {
  engineMode: string;
  pluginVersion: string;
  os: string;
  locale: string;
}

export interface FeedbackPayload extends FeedbackEnvironment {
  sentiment: FeedbackSentiment;
  message: string;
  contact?: string;
}

export function describeEngineForFeedback(
  s: Pick<VersoSettings, "engineMode" | "activeLocalAi" | "activeLocalAiLabel">,
): string {
  if (s.activeLocalAi !== "none") return `Local (${s.activeLocalAiLabel || s.activeLocalAi})`;
  if (s.engineMode === "verso_cloud") return "Verso Cloud";
  if (s.engineMode === "builtin") return "BYOK";
  return "External MCP";
}

export function formatFeedbackEnvironment(env: FeedbackEnvironment): string {
  return [env.engineMode, `v${env.pluginVersion}`, env.os, env.locale].join(" · ");
}

export function buildFeedbackPayload(
  input: { sentiment: FeedbackSentiment; message: string; contact?: string },
  env: FeedbackEnvironment,
): FeedbackPayload {
  const contact = (input.contact ?? "").trim().slice(0, FEEDBACK_MAX_CONTACT);
  return {
    sentiment: input.sentiment,
    message: input.message.trim().slice(0, FEEDBACK_MAX_MESSAGE),
    ...(contact ? { contact } : {}),
    engineMode: env.engineMode,
    pluginVersion: env.pluginVersion,
    os: env.os,
    locale: env.locale,
  };
}

const MAX_ERROR_CONTEXT = 300;

/**
 * Turns a failure message into context that is safe to offer for feedback: the vault path and
 * the note's own path/name are removed by value, then any absolute path, URL query or file name.
 */
export function redactErrorForFeedback(error: string, sensitive: Array<string | undefined> = []): string {
  let text = error;
  const known = sensitive
    .filter((v): v is string => typeof v === "string" && v.trim().length > 2)
    .sort((a, b) => b.length - a.length);
  for (const value of known) text = text.split(value).join("<redacted>");

  text = text
    .replace(/(https?:\/\/[^\s/?#'"`]+)[^\s'"`]*/g, "$1")
    .replace(/[A-Za-z]:\\[^\s'"`]+/g, "<path>")
    .replace(/~?(?:\/[^\s/'"`)]+){2,}\/?/g, "<path>")
    .replace(/[^\s/\\'"`]+\.(?:md|pdf|canvas|png|jpe?g|webp|svg)\b/gi, "<file>")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > MAX_ERROR_CONTEXT ? `${text.slice(0, MAX_ERROR_CONTEXT)}…` : text;
}

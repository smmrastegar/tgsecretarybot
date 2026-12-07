import Anthropic from "@anthropic-ai/sdk";
import { getAllSettings, setSetting } from "@/lib/db";
import { getSettings } from "@/lib/settings";

// Direct Claude calls (Anthropic API, not OpenRouter). Used when
// ANTHROPIC_API_KEY is set. The key is read ONLY from that env var:
// the SDK picks it up by itself, nothing is hardcoded or stored.
//
// Anthropic applies any promotional credit on the account automatically;
// code cannot pick it. When the account's credit runs out (and there is
// no paid balance) the API answers 402 billing_error: we tell the owner
// once per 6 hours and the caller falls back to the OpenRouter models.

export const ANTHROPIC_MODEL =
  process.env.ANTHROPIC_MODEL?.trim() || "claude-haiku-5-5";

// Prices per million tokens (prompts up to 100K tokens).
const RATES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

export function anthropicEnabled(): boolean {
  return !!process.env.ANTHROPIC_API_KEY?.trim();
}

/** Bare Claude ids (claude-haiku-5-5) go to Anthropic; "anthropic/..." ids stay on OpenRouter. */
export function isDirectAnthropicModel(model: string): boolean {
  return model.startsWith("claude-") && !model.includes("/");
}

let client: Anthropic | null = null;
function getClient(): Anthropic {
  // No apiKey argument: the SDK reads ANTHROPIC_API_KEY from the environment.
  client ??= new Anthropic({ maxRetries: 1 });
  return client;
}

type ChatPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };
type ChatMsg = { role: string; content: string | ChatPart[] };

function toBlocks(content: string | ChatPart[]): Anthropic.ContentBlockParam[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content.map((p): Anthropic.ContentBlockParam => {
    if (p.type === "text") return { type: "text", text: p.text };
    const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/s.exec(p.image_url.url);
    if (m) {
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: m[1] as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
          data: m[2]!,
        },
      };
    }
    return { type: "image", source: { type: "url", url: p.image_url.url } };
  });
}

export type AnthropicResult = {
  text: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
};

/**
 * Same message shape the OpenRouter path uses. System messages become the
 * top-level `system`. No temperature/top_p: Haiku 5.5 rejects them. Thinking
 * stays adaptive at low effort, so max_tokens gets extra room for it.
 */
export async function callAnthropic(
  model: string,
  messages: ChatMsg[],
  maxTokens: number,
): Promise<AnthropicResult> {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")))
    .join("\n\n");
  const turns: Anthropic.MessageParam[] = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: toBlocks(m.content) }));

  try {
    const res = await getClient().messages.create({
      model,
      max_tokens: maxTokens + 1024,
      ...(system ? { system } : {}),
      output_config: { effort: "low" },
      messages: turns,
    });
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    const promptTokens = res.usage.input_tokens ?? 0;
    const completionTokens = res.usage.output_tokens ?? 0;
    const rate = RATES[model];
    const costUsd = rate ? (promptTokens / 1e6) * rate.in + (completionTokens / 1e6) * rate.out : 0;
    return { text, promptTokens, completionTokens, costUsd };
  } catch (err) {
    if (err instanceof Anthropic.APIError && err.status === 402) await alertCreditGone();
    throw err;
  }
}

const ALERT_EVERY_MS = 6 * 60 * 60_000;
async function alertCreditGone(): Promise<void> {
  try {
    const s = await getAllSettings();
    if (Date.now() - Number(s.anthropicAlertAt || 0) < ALERT_EVERY_MS) return;
    await setSetting("anthropicAlertAt", String(Date.now()));
    const chat = (await getSettings().catch(() => null))?.ownerNotifyChatId;
    if (!chat) return;
    const { getBot } = await import("@/lib/bot");
    await getBot().api.sendMessage(
      chat,
      "⚠️ اعتبار حساب Anthropic (Claude) تمام شده یا اعتبار رایگان دیگر پوشش نمی‌دهد (خطای 402).\nربات فعلاً با مدل‌های OpenRouter کار می‌کند.\nبررسی: platform.claude.com/settings/billing\n(این پیام ۶ ساعت یک‌بار تکرار می‌شود.)",
    );
  } catch { /* the alert is best-effort */ }
}

/**
 * BALO AI → Google Gemini.
 *
 * Tries generateContent, then the OpenAI-compatible chat endpoint. Current
 * Flash aliases first; thinking tokens are given enough output budget so the
 * visible answer is not empty.
 */

import { loadServerEnv } from "@/lib/server-env";

const PER_CALL_MS = 20_000;
const DEFAULT_BUDGET_MS = 30_000;
const DEFAULT_MAX_TOKENS = 4096;

export const DEFAULT_STUDENT_MODEL = "gemini-flash-latest";
export const DEFAULT_STUDENT_FALLBACKS = [
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
];
export type StudentTurn = { role: "user" | "assistant"; content: string };

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };

function parseDataUrl(dataUrl: string) {
  const match = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1]!, data: match[2]! };
}

function buildContents(history: StudentTurn[], message: string, imageDataUrl: string | null) {
  const contents = history.map((turn) => ({
    role: turn.role === "assistant" ? "model" : "user",
    parts: [{ text: turn.content }] as GeminiPart[],
  }));

  const parts: GeminiPart[] = [{ text: message || "Please read this image and help me with it." }];
  if (imageDataUrl) {
    const img = parseDataUrl(imageDataUrl);
    if (img) parts.push({ inlineData: img });
  }
  contents.push({ role: "user", parts });
  return contents;
}

type GeminiReplyPart = { text?: string; thought?: boolean };
type GeminiPayload = {
  candidates?: { content?: { parts?: GeminiReplyPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
};
type GeminiAttempt = { model: string; keyIndex: number; status?: number; message: string };

function timeoutError(message = "Timed out waiting for the tutoring service.") {
  const err = new Error(message) as Error & { status?: number };
  err.status = 408;
  return err;
}

async function fetchWithTimeout(url: string, init: RequestInit, ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error: unknown) {
    const failure = error as { name?: string; code?: string };
    if (failure.name === "AbortError" || failure.code === "ABORT_ERR") throw timeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readGeminiText(payload: GeminiPayload) {
  const parts = payload?.candidates?.[0]?.content?.parts ?? [];
  const visible = parts
    .map((p) => {
      if (!p || p.thought === true) return "";
      return typeof p.text === "string" ? p.text : "";
    })
    .join("")
    .trim();
  if (visible) return visible;
  // Some thinking models only populate text on thought parts.
  return parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();
}

async function callGenerateContent(opts: {
  apiKey: string;
  model: string;
  system: string;
  contents: unknown;
  timeoutMs: number;
  maxOutputTokens: number;
  version: "v1beta" | "v1";
}) {
  const res = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/${opts.version}/models/${encodeURIComponent(opts.model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": opts.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: opts.system }] },
        contents: opts.contents,
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: opts.maxOutputTokens,
        },
      }),
    },
    opts.timeoutMs,
  );

  const raw = await res.text();
  if (!res.ok) {
    let msg = raw.slice(0, 300);
    try {
      msg = JSON.parse(raw)?.error?.message ?? msg;
    } catch {
      /* keep raw snippet */
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  let payload: GeminiPayload = {};
  try {
    payload = JSON.parse(raw) as GeminiPayload;
  } catch {
    throw new Error("Malformed response from the tutoring service.");
  }

  const text = readGeminiText(payload);
  if (!text) {
    const reason = payload?.candidates?.[0]?.finishReason ?? payload?.promptFeedback?.blockReason;
    throw new Error(`Empty answer${reason ? ` (${reason})` : ""}`);
  }
  return text;
}

async function callOpenAICompat(opts: {
  apiKey: string;
  model: string;
  system: string;
  history: StudentTurn[];
  message: string;
  timeoutMs: number;
  maxOutputTokens: number;
}) {
  const messages: { role: string; content: string }[] = [{ role: "system", content: opts.system }];
  for (const turn of opts.history) {
    messages.push({
      role: turn.role === "assistant" ? "assistant" : "user",
      content: turn.content,
    });
  }
  messages.push({ role: "user", content: opts.message || "Please help me with this." });

  const res = await fetchWithTimeout(
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        messages,
        temperature: 0.4,
        max_tokens: opts.maxOutputTokens,
      }),
    },
    opts.timeoutMs,
  );

  const raw = await res.text();
  if (!res.ok) {
    let msg = raw.slice(0, 300);
    try {
      msg = JSON.parse(raw)?.error?.message ?? msg;
    } catch {
      /* keep */
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  let payload: { choices?: { message?: { content?: string } }[] } = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("Malformed response from the tutoring service.");
  }
  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) throw new Error("Empty answer");
  return text;
}

function shouldRetry(status?: number, message = "") {
  if (status === undefined || status === 404 || status === 408 || status === 429 || (status ?? 0) >= 500) {
    return true;
  }
  if (status === 400 && /not found|invalid|unknown model|thinking/i.test(message)) return true;
  if (/empty answer/i.test(message)) return true;
  return false;
}

export async function generateStudentAnswer(opts: {
  system: string;
  history: StudentTurn[];
  message: string;
  imageDataUrl: string | null;
  model?: string | null;
  fallbackModels?: string[] | null;
  apiKeys: string[];
  budgetMs?: number;
  maxOutputTokens?: number;
}): Promise<{ answer: string; model: string; attempts: GeminiAttempt[] }> {
  loadServerEnv();
  const attempts: GeminiAttempt[] = [];
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const maxOutputTokens = opts.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
  const deadline = Date.now() + budgetMs;

  const chain = Array.from(
    new Set(
      [
        DEFAULT_STUDENT_MODEL,
        ...(opts.fallbackModels ?? []),
        opts.model,
        ...DEFAULT_STUDENT_FALLBACKS,
      ]
        .map((m) => (m ?? "").trim())
        .filter(Boolean),
    ),
  ).slice(0, 4);

  const contents = buildContents(opts.history, opts.message, opts.imageDataUrl);

  for (let keyIndex = 0; keyIndex < opts.apiKeys.length; keyIndex += 1) {
    const apiKey = opts.apiKeys[keyIndex];
    if (!apiKey) continue;
    for (const model of chain) {
      const left = deadline - Date.now();
      if (left < 2500) break;
      const timeoutMs = Math.min(PER_CALL_MS, left);
      try {
        try {
          const answer = await callGenerateContent({
            apiKey,
            model,
            system: opts.system,
            contents,
            timeoutMs,
            maxOutputTokens,
            version: "v1beta",
          });
          return { answer, model, attempts };
        } catch (first: unknown) {
          const fail = first as { status?: number };
          if (fail.status === 404) {
            const answer = await callGenerateContent({
              apiKey,
              model,
              system: opts.system,
              contents,
              timeoutMs,
              maxOutputTokens,
              version: "v1",
            });
            return { answer, model, attempts };
          }
          throw first;
        }
      } catch {
        try {
          const answer = await callOpenAICompat({
            apiKey,
            model,
            system: opts.system,
            history: opts.history,
            message: opts.message,
            timeoutMs,
            maxOutputTokens,
          });
          return { answer, model, attempts };
        } catch (error: unknown) {
          const failure = error as { status?: number; message?: string };
          const status = failure.status;
          const message = String(failure.message ?? error).slice(0, 200);
          attempts.push({ model, keyIndex, status, message });
          if (status === 401 || status === 403) break;
          if (!shouldRetry(status, message)) break;
        }
      }
    }
  }

  const last = attempts[attempts.length - 1];
  const err = new Error(last?.message ?? "No tutoring model is available.") as Error & {
    status?: number;
    attempts?: GeminiAttempt[];
  };
  err.status = last?.status;
  err.attempts = attempts;
  throw err;
}

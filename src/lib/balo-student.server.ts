/**
 * BALO AI talks to Google Gemini. gemini-2.0-flash was shut down in 2026;
 * current Flash IDs are 3.5-lite / 3.6 / flash-latest. Thinking is turned
 * off so the reply is real text, not an empty thought-only payload.
 */

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const PER_CALL_MS = 20_000;
const DEFAULT_BUDGET_MS = 28_000;
const DEFAULT_MAX_TOKENS = 2048;

export const DEFAULT_STUDENT_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_STUDENT_FALLBACKS = ["gemini-3.6-flash", "gemini-flash-latest"];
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

async function callGemini(opts: {
  apiKey: string;
  model: string;
  system: string;
  contents: unknown;
  timeoutMs: number;
  maxOutputTokens: number;
  disableThinking: boolean;
}) {
  const generationConfig: Record<string, unknown> = {
    temperature: 0.4,
    maxOutputTokens: opts.maxOutputTokens,
  };
  if (opts.disableThinking) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const res = await fetchWithTimeout(
    `${GEMINI_BASE}/${encodeURIComponent(opts.model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": opts.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: opts.system }] },
        contents: opts.contents,
        generationConfig,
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

  const text: string = (payload?.candidates?.[0]?.content?.parts ?? [])
    .map((p) => {
      if (!p || p.thought === true) return "";
      return typeof p.text === "string" ? p.text : "";
    })
    .join("")
    .trim();

  if (!text) {
    const reason = payload?.candidates?.[0]?.finishReason ?? payload?.promptFeedback?.blockReason;
    throw new Error(`Empty answer${reason ? ` (${reason})` : ""}`);
  }
  return text;
}

async function callGeminiFast(opts: {
  apiKey: string;
  model: string;
  system: string;
  contents: unknown;
  timeoutMs: number;
  maxOutputTokens: number;
}) {
  try {
    return await callGemini({ ...opts, disableThinking: true });
  } catch (error: unknown) {
    const failure = error as { status?: number; message?: string };
    if (failure.status === 400 && /thinking/i.test(String(failure.message))) {
      return await callGemini({ ...opts, disableThinking: false });
    }
    throw error;
  }
}

function shouldRetry(status?: number, message = "") {
  if (status === undefined || status === 404 || status === 408 || status === 429 || (status ?? 0) >= 500) {
    return true;
  }
  if (status === 400 && /not found|invalid|unknown model/i.test(message)) return true;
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
      if (left < 2000) break;
      try {
        const answer = await callGeminiFast({
          apiKey,
          model,
          system: opts.system,
          contents,
          timeoutMs: Math.min(PER_CALL_MS, left),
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

  const last = attempts[attempts.length - 1];
  const err = new Error(last?.message ?? "No tutoring model is available.") as Error & {
    status?: number;
    attempts?: GeminiAttempt[];
  };
  err.status = last?.status;
  err.attempts = attempts;
  throw err;
}

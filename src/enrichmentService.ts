import {
  GoogleGenerativeAI,
  GenerativeModel,
  GoogleGenerativeAIFetchError,
  GoogleGenerativeAIResponseError,
} from "@google/generative-ai";
import type { ValidatedLogEntry, EnrichmentItem } from "./schema.js";
import { EnrichmentResponseSchema } from "./schema.js";

// ─── Configuration ────────────────────────────────────────────────────────────
export interface EnrichmentConfig {
  batchSize: number;
  maxRetries: number;
  initialRetryDelayMs: number;
  maxRetryDelayMs: number;
  rateLimitDelayMs: number; // minimum ms between API calls to stay under free-tier RPM
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number; // always 0 — Gemini free tier has no prompt caching
  cache_read_input_tokens: number;     // always 0 — Gemini free tier has no prompt caching
}

export interface EnrichmentCallResult {
  items: EnrichmentItem[];
  usage: TokenUsage;
}

// ─── System prompt ────────────────────────────────────────────────────────────
// Passed as systemInstruction to the Gemini model config.
// Note: Gemini free tier does not support context caching, so this is re-sent every call.
const SYSTEM_PROMPT = `You are a financial risk assessment engine for a banking fraud detection system.
Your task is to analyze batches of bank transactions and assign risk scores.

TRANSACTION FIELDS:
- transaction_id: unique identifier for tracking
- timestamp: when the transaction occurred (ISO 8601)
- user_id: the account holder
- action: one of TRANSFER, WITHDRAWAL, DEPOSIT, PAYMENT, LOAN_PAYMENT
- amount: transaction amount in USD
- description: free-text memo from the transaction

RISK ASSESSMENT CRITERIA:

HIGH RISK indicators:
- Amounts above $50,000 (especially TRANSFER or WITHDRAWAL)
- Late-night transactions (00:00–05:00 UTC) for TRANSFER/WITHDRAWAL
- Round dollar amounts above $9,000 (structuring to avoid reporting thresholds)
- Descriptions mentioning: "overseas", "offshore", "wire transfer to overseas", "international"
- WITHDRAWAL of $10,000 or more (Bank Secrecy Act reporting threshold)

MEDIUM RISK indicators:
- Amounts between $5,000–$50,000 for TRANSFER or WITHDRAWAL
- Unusual hours (18:00–23:59 UTC) for large transactions (>$1,000)
- Round numbers ($1,000, $5,000, $10,000) without a clear description
- LOAN_PAYMENT significantly above typical ranges (>$20,000)
- Vague or very short descriptions for large amounts

LOW RISK indicators:
- Normal business hours (08:00–17:00 UTC)
- Amounts under $1,000
- Clear, specific descriptions
- DEPOSIT transactions
- Routine PAYMENT or LOAN_PAYMENT with reasonable amounts

FRAUD SUSPICION — set is_fraud_suspected=true when:
- risk_level is High AND any of: overseas wire, structuring pattern, or late-night high-amount withdrawal
- Round number above $9,000 with vague description
- TRANSFER above $50,000 with description mentioning overseas/offshore

OUTPUT FORMAT:
Return a valid JSON array and nothing else — no markdown fences, no explanation text, no trailing commas.
The array must contain exactly one object per transaction in the input batch, in the same order.
Each object must have exactly these fields:
{
  "transaction_id": "<string — must match input transaction_id exactly>",
  "risk_level": "<exactly one of: Low, Medium, High>",
  "is_fraud_suspected": <boolean — true or false, no quotes>,
  "justification": "<1-2 sentences explaining the key risk factors>"
}`;

// ─── Helpers ──────────────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Parse "Please retry in X.Xs" from Gemini 429 error messages.
function parseRetryAfterMs(error: unknown): number | null {
  const msg = error instanceof Error ? error.message : String(error);
  const match = msg.match(/retry in ([\d.]+)s/i);
  if (match?.[1]) {
    return Math.ceil(parseFloat(match[1]) * 1000) + 1000; // +1s buffer
  }
  return null;
}

function buildUserMessage(batch: ValidatedLogEntry[]): string {
  const transactions = batch.map((entry) => ({
    transaction_id: entry.transaction_id,
    timestamp: entry.timestamp,
    user_id: entry.user_id,
    action: entry.action,
    amount: entry.amount,
    description: entry.description,
  }));
  return `Analyze these ${batch.length} transactions and return the JSON array:\n\n${JSON.stringify(transactions, null, 2)}`;
}

function extractJsonArray(text: string): unknown {
  // Strip any accidental markdown code fences the model may produce
  const stripped = text
    .replace(/^```json\s*/m, "")
    .replace(/^```\s*/m, "")
    .replace(/```\s*$/m, "")
    .trim();
  return JSON.parse(stripped);
}

// ─── Core API call ────────────────────────────────────────────────────────────
async function callGemini(
  model: GenerativeModel,
  batch: ValidatedLogEntry[],
): Promise<EnrichmentCallResult> {
  const result = await model.generateContent(buildUserMessage(batch));
  const response = result.response;
  const text = response.text();
  if (!text) {
    throw new Error("Gemini returned an empty response");
  }

  const raw = extractJsonArray(text);
  const items = EnrichmentResponseSchema.parse(raw);
  const meta = response.usageMetadata;

  return {
    items,
    usage: {
      input_tokens: meta?.promptTokenCount ?? 0,
      output_tokens: meta?.candidatesTokenCount ?? 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

// ─── Retry wrapper ────────────────────────────────────────────────────────────
async function callWithRetry(
  model: GenerativeModel,
  batch: ValidatedLogEntry[],
  config: EnrichmentConfig,
  enforceRateLimit: () => Promise<void>,
): Promise<EnrichmentCallResult> {
  let lastError: unknown;
  let delayMs = config.initialRetryDelayMs;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    try {
      await enforceRateLimit();
      return await callGemini(model, batch);
    } catch (error) {
      lastError = error;

      // Non-retryable: safety block — retrying the same content won't unblock it
      if (error instanceof GoogleGenerativeAIResponseError) {
        throw error;
      }

      // Non-retryable: bad API key, forbidden, wrong model name, malformed request
      if (error instanceof GoogleGenerativeAIFetchError) {
        const status = error.status;
        if (
          status === 400 ||
          status === 401 ||
          status === 403 ||
          status === 404
        ) {
          throw error;
        }

        // 429: respect Retry-After from the error message before exponential backoff
        if (status === 429) {
          const retryAfterMs = parseRetryAfterMs(error);
          if (retryAfterMs !== null && attempt < config.maxRetries) {
            await sleep(retryAfterMs);
            delayMs = Math.min(delayMs * 2, config.maxRetryDelayMs);
            continue;
          }
        }
      }

      if (attempt >= config.maxRetries) break;

      // Exponential backoff with jitter — spreads retries to avoid thundering herd
      const jitter = Math.random() * 100;
      await sleep(delayMs + jitter);
      delayMs = Math.min(delayMs * 2, config.maxRetryDelayMs);
    }
  }

  throw lastError;
}

// ─── Public factory ───────────────────────────────────────────────────────────
// One model instance created once and reused for all batches.
export function createEnrichmentService(config: EnrichmentConfig): {
  enrichBatch(batch: ValidatedLogEntry[]): Promise<EnrichmentCallResult>;
} {
  const apiKey = process.env["GEMINI_API_KEY"];
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY environment variable is not set. Copy .env.example to .env and add your key.",
    );
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: "gemini-2.0-flash",
    systemInstruction: SYSTEM_PROMPT,
    generationConfig: {
      maxOutputTokens: 4096,
      responseMimeType: "application/json",
    },
  });

  // Tracks the timestamp of the last API call to enforce inter-request spacing.
  let lastCallTimeMs = 0;
  async function enforceRateLimit(): Promise<void> {
    const now = Date.now();
    const elapsed = now - lastCallTimeMs;
    if (elapsed < config.rateLimitDelayMs) {
      await sleep(config.rateLimitDelayMs - elapsed);
    }
    lastCallTimeMs = Date.now();
  }

  return {
    async enrichBatch(batch: ValidatedLogEntry[]): Promise<EnrichmentCallResult> {
      return callWithRetry(model, batch, config, enforceRateLimit);
    },
  };
}

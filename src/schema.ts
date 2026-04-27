import { z } from "zod";

// ─── Raw parse result ────────────────────────────────────────────────────────
// Fields are raw strings straight from splitting the log line on " || ".
// No type coercion yet — that happens in ValidatedLogEntrySchema.
export const RawLogLineSchema = z.object({
  timestamp_raw: z.string(),
  user_id_raw: z.string(),
  action_raw: z.string(),
  amount_raw: z.string(),
  description_raw: z.string(),
});
export type RawLogLine = z.infer<typeof RawLogLineSchema>;

// ─── Validated log entry ─────────────────────────────────────────────────────
export const ActionSchema = z.enum([
  "TRANSFER",
  "WITHDRAWAL",
  "DEPOSIT",
  "PAYMENT",
  "LOAN_PAYMENT",
]);
export type Action = z.infer<typeof ActionSchema>;

export const ValidatedLogEntrySchema = z.object({
  transaction_id: z.string(), // "txn_0000001" — synthesized from line number
  timestamp: z.string().datetime(),
  user_id: z.string().min(1),
  action: ActionSchema,
  amount: z.number().positive(),
  description: z.string().min(1),
});
export type ValidatedLogEntry = z.infer<typeof ValidatedLogEntrySchema>;

// ─── Claude enrichment response ───────────────────────────────────────────────
export const RiskLevelSchema = z.enum(["Low", "Medium", "High"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const EnrichmentItemSchema = z.object({
  transaction_id: z.string(),
  risk_level: RiskLevelSchema,
  is_fraud_suspected: z.boolean(),
  justification: z.string().min(1),
});
export type EnrichmentItem = z.infer<typeof EnrichmentItemSchema>;

// The full JSON array Claude returns — must have at least one element.
export const EnrichmentResponseSchema = z.array(EnrichmentItemSchema).min(1);
export type EnrichmentResponse = z.infer<typeof EnrichmentResponseSchema>;

// ─── Final enriched JSONL output ─────────────────────────────────────────────
export const EnrichedOutputRecordSchema = ValidatedLogEntrySchema.merge(
  EnrichmentItemSchema,
).extend({
  record_type: z.literal("enriched"),
  enriched_at: z.string().datetime(),
  pipeline_version: z.literal("1.0.0"),
});
export type EnrichedOutputRecord = z.infer<typeof EnrichedOutputRecordSchema>;

// ─── Error record (parse / validate / enrich failures) ───────────────────────
// Written to the same JSONL output so failures are traceable without a separate log file.
export const ErrorRecordSchema = z.object({
  record_type: z.literal("error"),
  line_number: z.number().int().positive(),
  raw_line: z.string(),
  error_stage: z.enum(["parse", "validate", "enrich"]),
  error_message: z.string(),
  timestamp: z.string().datetime(),
});
export type ErrorRecord = z.infer<typeof ErrorRecordSchema>;

// ─── Pipeline stats ──────────────────────────────────────────────────────────
export interface PipelineStats {
  lines_read: number;
  lines_parsed: number;
  lines_validated: number;
  lines_failed_parse: number;
  lines_failed_validate: number;
  batches_sent: number;
  batches_failed: number;
  lines_enriched: number;
  lines_failed_enrich: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
  start_time_ms: number;
  end_time_ms?: number;
}

export function makeEmptyStats(): PipelineStats {
  return {
    lines_read: 0,
    lines_parsed: 0,
    lines_validated: 0,
    lines_failed_parse: 0,
    lines_failed_validate: 0,
    batches_sent: 0,
    batches_failed: 0,
    lines_enriched: 0,
    lines_failed_enrich: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
    start_time_ms: Date.now(),
  };
}

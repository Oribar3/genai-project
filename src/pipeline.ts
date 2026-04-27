import fs from "fs";
import readline from "readline";
import type {
  ValidatedLogEntry,
  EnrichedOutputRecord,
  ErrorRecord,
  PipelineStats,
} from "./schema.js";
import {
  RawLogLineSchema,
  ValidatedLogEntrySchema,
  makeEmptyStats,
} from "./schema.js";
import type {
  EnrichmentConfig,
  EnrichmentCallResult,
} from "./enrichmentService.js";
import { createEnrichmentService } from "./enrichmentService.js";

// ─── Public config & interface ────────────────────────────────────────────────
export interface PipelineConfig {
  inputPath: string;
  outputPath: string;
  enrichmentConfig: EnrichmentConfig;
  lineLimit?: number; // stop after processing this many lines (useful for testing)
}

// ─── Output writing ───────────────────────────────────────────────────────────
// Writes one JSONL line. Promisified so the pipeline can await backpressure.
function writeRecord(
  stream: fs.WriteStream,
  record: EnrichedOutputRecord | ErrorRecord,
): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(JSON.stringify(record) + "\n", (err) =>
      err ? reject(err) : resolve(),
    );
  });
}

// ─── Error record factories ───────────────────────────────────────────────────
function makeParseError(rawLine: string, lineNumber: number): ErrorRecord {
  return {
    record_type: "error",
    line_number: lineNumber,
    raw_line: rawLine,
    error_stage: "parse",
    error_message:
      "Line does not contain exactly 5 fields separated by ' || '",
    timestamp: new Date().toISOString(),
  };
}

function makeValidateError(
  rawLine: string,
  lineNumber: number,
  message: string,
): ErrorRecord {
  return {
    record_type: "error",
    line_number: lineNumber,
    raw_line: rawLine,
    error_stage: "validate",
    error_message: message,
    timestamp: new Date().toISOString(),
  };
}

function makeEnrichError(
  entry: ValidatedLogEntry,
  message: string,
): ErrorRecord {
  return {
    record_type: "error",
    // The line number is encoded in transaction_id ("txn_0000042" → 42)
    line_number: parseInt(entry.transaction_id.replace("txn_", ""), 10),
    raw_line: `${entry.timestamp} || ${entry.user_id} || ${entry.action} || ${entry.amount} || ${entry.description}`,
    error_stage: "enrich",
    error_message: message,
    timestamp: new Date().toISOString(),
  };
}

// ─── Parse step ───────────────────────────────────────────────────────────────
// Returns null on any parse failure — never throws — so the pipeline can
// convert failures to ErrorRecords and continue without crashing.
function parseLine(
  line: string,
  lineNumber: number,
): { raw: ReturnType<typeof RawLogLineSchema.parse>; lineNumber: number } | null {
  const parts = line.split(" || ");
  if (parts.length !== 5) return null;

  const result = RawLogLineSchema.safeParse({
    timestamp_raw: parts[0],
    user_id_raw: parts[1],
    action_raw: parts[2],
    amount_raw: parts[3],
    description_raw: parts[4],
  });

  if (!result.success) return null;
  return { raw: result.data, lineNumber };
}

// ─── Validate step ────────────────────────────────────────────────────────────
type ValidateResult =
  | { _tag: "ok"; entry: ValidatedLogEntry; rawLine: string }
  | { _tag: "error"; record: ErrorRecord; rawLine: string };

function validateEntry(
  raw: ReturnType<typeof RawLogLineSchema.parse>,
  lineNumber: number,
): ValidateResult {
  const rawLine = `${raw.timestamp_raw} || ${raw.user_id_raw} || ${raw.action_raw} || ${raw.amount_raw} || ${raw.description_raw}`;

  const amount = parseFloat(raw.amount_raw);
  if (isNaN(amount)) {
    return {
      _tag: "error",
      record: makeValidateError(
        rawLine,
        lineNumber,
        `Invalid amount: "${raw.amount_raw}"`,
      ),
      rawLine,
    };
  }

  const result = ValidatedLogEntrySchema.safeParse({
    transaction_id: `txn_${String(lineNumber).padStart(7, "0")}`,
    timestamp: raw.timestamp_raw,
    user_id: raw.user_id_raw,
    action: raw.action_raw,
    amount,
    description: raw.description_raw,
  });

  if (!result.success) {
    return {
      _tag: "error",
      record: makeValidateError(rawLine, lineNumber, result.error.message),
      rawLine,
    };
  }

  return { _tag: "ok", entry: result.data, rawLine };
}

// ─── Batch flush ──────────────────────────────────────────────────────────────
// Sends one batch to Claude and writes results. Any error is isolated to this
// batch — the pipeline loop itself never catches, so programming errors still
// surface while API/network errors are absorbed per-batch.
async function flushBatch(
  batch: ValidatedLogEntry[],
  enricher: { enrichBatch(b: ValidatedLogEntry[]): Promise<EnrichmentCallResult> },
  outputStream: fs.WriteStream,
  stats: PipelineStats,
): Promise<void> {
  stats.batches_sent++;
  try {
    const { items, usage } = await enricher.enrichBatch(batch);

    // Accumulate token usage for the final stats summary
    stats.cache_creation_input_tokens += usage.cache_creation_input_tokens;
    stats.cache_read_input_tokens += usage.cache_read_input_tokens;
    stats.total_input_tokens += usage.input_tokens;
    stats.total_output_tokens += usage.output_tokens;

    // Match by transaction_id — defensive against Claude reordering the array
    const enrichmentMap = new Map(
      items.map((item) => [item.transaction_id, item]),
    );

    for (const entry of batch) {
      const enrichment = enrichmentMap.get(entry.transaction_id);
      if (enrichment === undefined) {
        await writeRecord(
          outputStream,
          makeEnrichError(entry, "transaction_id missing from enrichment response"),
        );
        stats.lines_failed_enrich++;
        continue;
      }

      const record: EnrichedOutputRecord = {
        record_type: "enriched",
        ...entry,
        ...enrichment,
        enriched_at: new Date().toISOString(),
        pipeline_version: "1.0.0",
      };
      await writeRecord(outputStream, record);
      stats.lines_enriched++;
    }
  } catch (error) {
    // Non-retryable error or exhausted retries — mark every entry in this batch
    stats.batches_failed++;
    const message = error instanceof Error ? error.message : String(error);
    for (const entry of batch) {
      await writeRecord(outputStream, makeEnrichError(entry, message));
      stats.lines_failed_enrich++;
    }
  }
}

// ─── Main pipeline ────────────────────────────────────────────────────────────
// Uses fs.createReadStream + readline so only one line at a time is in memory.
// This is critical for production scalability: a 10 GB log file processes with
// the same ~50 MB memory footprint as a 1 MB file. If you read the whole file
// with fs.readFileSync, Node.js heap would need to hold the entire contents,
// which crashes or causes OOM kills for large inputs.
export async function runPipeline(config: PipelineConfig): Promise<PipelineStats> {
  const stats = makeEmptyStats();

  // Ensure output directory exists
  const outputDir = config.outputPath.substring(0, config.outputPath.lastIndexOf("/"));
  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  const enricher = createEnrichmentService(config.enrichmentConfig);
  const outputStream = fs.createWriteStream(config.outputPath, { encoding: "utf-8" });

  const fileStream = fs.createReadStream(config.inputPath, { encoding: "utf-8" });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  const batch: ValidatedLogEntry[] = [];

  for await (const line of rl) {
    if (config.lineLimit !== undefined && stats.lines_read >= config.lineLimit) break;
    stats.lines_read++;

    const trimmed = line.trim();
    if (trimmed === "") continue;

    const parsed = parseLine(trimmed, stats.lines_read);
    if (parsed === null) {
      await writeRecord(outputStream, makeParseError(trimmed, stats.lines_read));
      stats.lines_failed_parse++;
      continue;
    }
    stats.lines_parsed++;

    const validated = validateEntry(parsed.raw, stats.lines_read);
    if (validated._tag === "error") {
      await writeRecord(outputStream, validated.record);
      stats.lines_failed_validate++;
      continue;
    }
    stats.lines_validated++;

    batch.push(validated.entry);

    if (batch.length >= config.enrichmentConfig.batchSize) {
      await flushBatch(batch, enricher, outputStream, stats);
      // Reuse the array allocation to reduce GC pressure on long runs
      batch.length = 0;
    }
  }

  // Flush the final partial batch (last N < batchSize lines)
  if (batch.length > 0) {
    await flushBatch(batch, enricher, outputStream, stats);
    batch.length = 0;
  }

  // Wait for all buffered writes to flush before closing
  await new Promise<void>((resolve, reject) => {
    outputStream.end((err: Error | null | undefined) =>
      err ? reject(err) : resolve(),
    );
  });

  stats.end_time_ms = Date.now();
  return stats;
}

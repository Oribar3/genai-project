import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import { runPipeline } from "./pipeline.js";
import type { PipelineConfig } from "./pipeline.js";
import type { PipelineStats } from "./schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── CLI argument parser ───────────────────────────────────────────────────────
function parseArgs(argv: string[]): { input: string; output: string; limit?: number } {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length - 1; i++) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key !== undefined && val !== undefined && key.startsWith("--")) {
      args[key.slice(2)] = val;
    }
  }

  const input =
    args["input"] ??
    path.resolve(__dirname, "../data/sample_logs.txt");

  const output =
    args["output"] ??
    path.resolve(__dirname, "../output/enriched.jsonl");

  const limit = args["limit"] !== undefined ? parseInt(args["limit"], 10) : undefined;

  return { input, output, limit };
}

// ─── Stats printer ─────────────────────────────────────────────────────────────
// Printed to stderr so JSONL stdout redirects (e.g. tsx src/index.ts > out.jsonl)
// are not corrupted by summary text.
function printStats(stats: PipelineStats): void {
  const elapsed = ((stats.end_time_ms ?? Date.now()) - stats.start_time_ms) / 1000;
  const totalFailed =
    stats.lines_failed_parse +
    stats.lines_failed_validate +
    stats.lines_failed_enrich;

  process.stderr.write("\n=== Pipeline Complete ===\n");
  process.stderr.write(`Lines read:              ${stats.lines_read.toLocaleString()}\n`);
  process.stderr.write(`Lines parsed:            ${stats.lines_parsed.toLocaleString()}\n`);
  process.stderr.write(`Lines validated:         ${stats.lines_validated.toLocaleString()}\n`);
  process.stderr.write(`Lines enriched:          ${stats.lines_enriched.toLocaleString()}\n`);
  process.stderr.write(`Lines failed (total):    ${totalFailed.toLocaleString()}\n`);
  process.stderr.write(`  ↳ parse failures:      ${stats.lines_failed_parse.toLocaleString()}\n`);
  process.stderr.write(`  ↳ validate failures:   ${stats.lines_failed_validate.toLocaleString()}\n`);
  process.stderr.write(`  ↳ enrich failures:     ${stats.lines_failed_enrich.toLocaleString()}\n`);
  process.stderr.write(`Batches sent:            ${stats.batches_sent.toLocaleString()}\n`);
  process.stderr.write(`Batches failed:          ${stats.batches_failed.toLocaleString()}\n`);
  process.stderr.write(`\nToken usage:\n`);
  process.stderr.write(`  Total input tokens:    ${stats.total_input_tokens.toLocaleString()}\n`);
  process.stderr.write(`  Total output tokens:   ${stats.total_output_tokens.toLocaleString()}\n`);
  process.stderr.write(`  Prompt caching:        N/A (Gemini free tier)\n`);
  process.stderr.write(`\nElapsed: ${elapsed.toFixed(1)}s\n`);
}

// ─── Entry point ──────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const { input, output, limit } = parseArgs(process.argv.slice(2));

  const enrichmentConfig = {
    batchSize: parseInt(process.env["BATCH_SIZE"] ?? "5", 10),
    maxRetries: parseInt(process.env["MAX_RETRIES"] ?? "3", 10),
    initialRetryDelayMs: parseInt(
      process.env["INITIAL_RETRY_DELAY_MS"] ?? "1000",
      10,
    ),
    maxRetryDelayMs: parseInt(
      process.env["MAX_RETRY_DELAY_MS"] ?? "30000",
      10,
    ),
    rateLimitDelayMs: parseInt(
      process.env["RATE_LIMIT_DELAY_MS"] ?? "4500",
      10,
    ),
  };

  const config: PipelineConfig = {
    inputPath: input,
    outputPath: output,
    enrichmentConfig,
    lineLimit: limit,
  };

  process.stderr.write(`Financial Risk Enrichment Pipeline\n`);
  process.stderr.write(`Input:      ${input}\n`);
  process.stderr.write(`Output:     ${output}\n`);
  process.stderr.write(`Batch size: ${enrichmentConfig.batchSize}\n`);
  process.stderr.write(`Rate limit: ${enrichmentConfig.rateLimitDelayMs}ms between calls\n`);
  if (limit !== undefined) {
    process.stderr.write(`Line limit: ${limit}\n`);
  }
  process.stderr.write(`\n`);

  const stats = await runPipeline(config);
  printStats(stats);
}

main().catch((err) => {
  console.error("Pipeline failed with unrecoverable error:", err);
  process.exit(1);
});

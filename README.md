# Financial Risk Enrichment Pipeline

A production-grade TypeScript pipeline that processes millions of legacy banking log lines and uses Claude AI to classify each transaction by fraud risk.

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure your API key
cp .env.example .env
# Edit .env and set ANTHROPIC_API_KEY=sk-ant-...

# 3. Generate 50,000 sample log lines
npm run generate

# 4. Run the enrichment pipeline
npm start
```

Output is written to `output/enriched.jsonl` — one JSON object per line.

## Project Structure

```
src/
  schema.ts            Zod schemas + TypeScript types (single source of truth)
  enrichmentService.ts Anthropic client, prompt caching, retry/backoff logic
  pipeline.ts          Stream orchestration, batch accumulator, JSONL writer
  dummy-generator.ts   Generates 50,000-line sample log file
  index.ts             CLI entry point, stats printer
data/                  Generated log files (gitignored)
output/                Enrichment results (gitignored)
```

## Input Format

The pipeline reads legacy double-pipe delimited logs:

```
TIMESTAMP || USER_ID || ACTION || AMOUNT || DESCRIPTION
```

Example:
```
2024-03-15T14:23:45Z || USR_042 || TRANSFER || 9900.00 || Cash withdrawal
2024-03-15T02:11:03Z || USR_117 || TRANSFER || 75000.00 || Wire transfer to overseas account
```

Valid actions: `TRANSFER`, `WITHDRAWAL`, `DEPOSIT`, `PAYMENT`, `LOAN_PAYMENT`

## Output Format

Each line of the output JSONL is either an enriched record or an error record:

**Enriched record:**
```json
{
  "record_type": "enriched",
  "transaction_id": "txn_0000042",
  "timestamp": "2024-03-15T14:23:45Z",
  "user_id": "USR_042",
  "action": "TRANSFER",
  "amount": 9900.00,
  "description": "Cash withdrawal",
  "risk_level": "High",
  "is_fraud_suspected": true,
  "justification": "Round amount just below $10,000 BSA reporting threshold is a classic structuring indicator. Combined with a vague description, this matches fraud patterns.",
  "enriched_at": "2024-04-26T10:00:00Z",
  "pipeline_version": "1.0.0"
}
```

**Error record:**
```json
{
  "record_type": "error",
  "line_number": 1337,
  "raw_line": "malformed || line",
  "error_stage": "parse",
  "error_message": "Line does not contain exactly 5 fields separated by ' || '",
  "timestamp": "2024-04-26T10:00:00Z"
}
```

## Architecture Decisions

### Why Streams — O(1) Memory at Any Scale

```
fs.createReadStream → readline.createInterface → for await (line of rl)
```

The pipeline never loads the full file into RAM. At any moment, at most one batch (5–10 entries) is in memory. A 10 GB log file processes with the same ~50 MB memory footprint as a 10 KB file.

The alternative — `fs.readFileSync` or `fs.promises.readFile` — would load the entire file into Node.js heap before processing begins. At enterprise scale (millions of lines, gigabytes of data), this causes out-of-memory crashes or excessive GC pauses. Streams are not a micro-optimization; they are the only viable approach for production log processing.

### Why Zod — Runtime Type Safety at the Parse Boundary

The legacy log format is uncontrolled input: the pipeline cannot assume every line is well-formed. Zod schemas validate each line at the exact moment it crosses from raw string to typed data. If validation fails, the line becomes an `ErrorRecord` in the output — preserving the raw text for debugging — and the pipeline continues.

TypeScript types are derived directly from Zod schemas via `z.infer<>`:

```typescript
export const ValidatedLogEntrySchema = z.object({ ... });
export type ValidatedLogEntry = z.infer<typeof ValidatedLogEntrySchema>;
```

This means the runtime validator and the compile-time type can never diverge. If you change the schema, the type changes automatically — there is no separate interface to update.

### Why Batching + Prompt Caching — 90% Token Cost Reduction

**Batching:** Each API call carries overhead — network round-trip, token processing, response generation. Sending 1 transaction per call at 50,000 transactions would make 50,000 API calls. Batching 8 transactions per call reduces that to ~6,250 calls, with roughly the same wall-clock time per entry (Claude processes 8 entries almost as fast as 1).

**Prompt caching:** The system prompt (~600 tokens) describes the risk assessment rules. It is identical for every batch. Without caching, those 600 tokens are billed 6,250 times. With `cache_control: { type: "ephemeral" }`, the system prompt is cached after the first call. Subsequent calls are billed at approximately 10% of the uncached rate for the cached prefix.

Rough savings on a 50,000-line run:
- 6,250 calls × 600 system prompt tokens = 3,750,000 tokens without caching
- With caching: ~600 tokens (first call, cache creation) + 6,249 × 60 tokens (cache reads) = ~375,540 tokens
- **~90% reduction in system prompt token cost**

The batch size of 8 is a deliberate tradeoff: larger batches reduce call count further but increase the "blast radius" if a batch fails — all N entries must be retried or written as errors together.

### Why Claude — Holistic Reasoning for Financial Risk

A traditional rules engine can match `amount > 10000 → flag`. It cannot understand that a $9,900 transfer at 2:47 AM described as "Transfer funds" is suspicious because it combines three soft signals simultaneously: near-threshold amount (structuring), late-night timing, and a vague description.

Claude's reasoning integrates these signals holistically and produces a `justification` field — a natural language explanation of exactly which factors triggered the classification. This is critical for compliance: financial regulators (FinCEN, BSA) require that flagged transactions be explainable to human auditors. A boolean `is_fraud: true` without explanation is not audit-ready. A sentence explaining "Round amount just below the $10,000 BSA reporting threshold combined with late-night timing and vague description" is.

### Error Isolation Design

Errors are caught at the narrowest possible scope. The main pipeline loop has no try/catch:

| Stage | Error handling |
|---|---|
| `parseLine()` | Returns `null` — never throws |
| `validateEntry()` | Returns `{ _tag: "error" }` discriminated union — never throws |
| `flushBatch()` | Catches all errors, writes per-entry `ErrorRecord`s, never propagates |

Only programming errors (wrong file path, disk full) escape to the top-level handler and exit the process. API timeouts, rate limits, malformed Claude responses, and bad log lines all produce `ErrorRecord`s in the output and allow the pipeline to continue.

## Configuration

All configuration is via environment variables (`.env` file):

| Variable | Default | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | required | Your Anthropic API key |
| `BATCH_SIZE` | `8` | Transactions per API call (5–10 recommended) |
| `MAX_RETRIES` | `4` | Retry attempts for transient API errors |
| `INITIAL_RETRY_DELAY_MS` | `1000` | First retry wait in milliseconds |
| `MAX_RETRY_DELAY_MS` | `30000` | Maximum retry wait (exponential backoff ceiling) |

CLI args override file defaults:
```bash
tsx src/index.ts --input /path/to/logs.txt --output /path/to/output.jsonl
```

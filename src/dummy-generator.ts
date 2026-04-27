/**
 * Standalone script — no imports from pipeline modules.
 * Run: npm run generate
 * Writes 50,000 lines to data/sample_logs.txt via a WriteStream (line-by-line,
 * never holding all 50K lines in memory at once).
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = path.resolve(__dirname, "../data/sample_logs.txt");
const TOTAL_LINES = 50_000;

// ─── Weighted random selection ─────────────────────────────────────────────────
function weightedRandom<T>(items: readonly T[], weights: readonly number[]): T {
  const total = weights.reduce((a, b) => a + b, 0);
  let rand = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    rand -= weights[i] ?? 0;
    if (rand <= 0) return items[i] as T;
  }
  return items[items.length - 1] as T;
}

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randFloat(min: number, max: number, decimals = 2): number {
  return parseFloat((Math.random() * (max - min) + min).toFixed(decimals));
}

// ─── Timestamp generation ─────────────────────────────────────────────────────
// ~80% business hours, ~15% evening, ~5% late-night (suspicious window)
type TimeSlot = "business" | "evening" | "latenight";

function generateTimestamp(slot?: TimeSlot): string {
  const baseDate = new Date("2024-01-01T00:00:00Z");
  const dayOffset = randInt(0, 364);
  baseDate.setDate(baseDate.getDate() + dayOffset);

  const chosen: TimeSlot =
    slot ?? weightedRandom<TimeSlot>(["business", "evening", "latenight"], [80, 15, 5]);

  let hour: number;
  switch (chosen) {
    case "business":
      hour = randInt(8, 17);
      break;
    case "evening":
      hour = randInt(18, 23);
      break;
    case "latenight":
      hour = randInt(0, 5);
      break;
  }

  baseDate.setUTCHours(hour, randInt(0, 59), randInt(0, 59), 0);
  return baseDate.toISOString();
}

// ─── Amount generators ─────────────────────────────────────────────────────────
const ACTIONS = [
  "TRANSFER",
  "WITHDRAWAL",
  "DEPOSIT",
  "PAYMENT",
  "LOAN_PAYMENT",
] as const;
type Action = (typeof ACTIONS)[number];

// Weights: DEPOSIT 30%, PAYMENT 25%, WITHDRAWAL 20%, TRANSFER 15%, LOAN_PAYMENT 10%
const ACTION_WEIGHTS = [15, 20, 30, 25, 10];

function generateNormalAmount(action: Action): number {
  switch (action) {
    case "TRANSFER":
      return randFloat(100, 50_000);
    case "WITHDRAWAL":
      return randFloat(20, 5_000);
    case "DEPOSIT":
      return randFloat(100, 100_000);
    case "PAYMENT":
      return randFloat(10, 2_000);
    case "LOAN_PAYMENT":
      return randFloat(500, 50_000);
  }
}

// ─── Description pool ─────────────────────────────────────────────────────────
const DESCRIPTIONS: Record<Action, string[]> = {
  TRANSFER: [
    "Transfer to savings account",
    "Monthly rent payment transfer",
    "Transfer to joint account",
    "Payroll funding transfer",
    "Business expense transfer",
    "Investment account funding",
    "Bill payment transfer",
    "Family support transfer",
  ],
  WITHDRAWAL: [
    "ATM withdrawal",
    "Cash withdrawal at branch",
    "ATM withdrawal - daily limit",
    "Petty cash withdrawal",
    "Emergency cash withdrawal",
  ],
  DEPOSIT: [
    "Payroll deposit",
    "Direct deposit - employer",
    "Tax refund deposit",
    "Insurance payout",
    "Freelance payment received",
    "Dividend deposit",
    "Rental income deposit",
    "Bonus payment",
  ],
  PAYMENT: [
    "Utility bill payment",
    "Credit card payment",
    "Insurance premium payment",
    "Subscription service payment",
    "Medical bill payment",
    "Online purchase",
    "Grocery store payment",
    "Restaurant payment",
  ],
  LOAN_PAYMENT: [
    "Monthly mortgage payment",
    "Auto loan payment",
    "Student loan payment",
    "Personal loan payment",
    "Home equity loan payment",
    "Business loan installment",
  ],
};

function pickDescription(action: Action): string {
  const options = DESCRIPTIONS[action];
  return options[randInt(0, options.length - 1)] ?? "Payment";
}

// ─── Suspicious pattern generators ────────────────────────────────────────────
type SuspiciousPattern =
  | "overseas_wire"
  | "structuring"
  | "latenight_large"
  | "round_number";

function generateSuspiciousLine(userId: string): string {
  const pattern = weightedRandom<SuspiciousPattern>(
    ["overseas_wire", "structuring", "latenight_large", "round_number"],
    [25, 35, 25, 15],
  );

  switch (pattern) {
    case "overseas_wire": {
      const amount = randFloat(15_000, 200_000);
      const ts = generateTimestamp();
      return `${ts} || ${userId} || TRANSFER || ${amount.toFixed(2)} || Wire transfer to overseas account`;
    }
    case "structuring": {
      // Just under the $10K BSA reporting threshold — classic structuring signal
      const amount = randFloat(9_000, 9_999);
      const roundAmount = Math.round(amount / 100) * 100;
      const ts = generateTimestamp();
      return `${ts} || ${userId} || WITHDRAWAL || ${roundAmount.toFixed(2)} || Cash withdrawal`;
    }
    case "latenight_large": {
      const amount = randFloat(8_000, 80_000);
      const ts = generateTimestamp("latenight");
      return `${ts} || ${userId} || TRANSFER || ${amount.toFixed(2)} || Transfer`;
    }
    case "round_number": {
      // Round thousands with vague description — potential structuring
      const amount = randInt(10, 50) * 1_000;
      const ts = generateTimestamp();
      return `${ts} || ${userId} || TRANSFER || ${amount.toFixed(2)} || Transfer funds`;
    }
  }
}

// ─── Normal line generator ─────────────────────────────────────────────────────
function generateNormalLine(userId: string): string {
  const action = weightedRandom<Action>(ACTIONS, ACTION_WEIGHTS);
  const amount = generateNormalAmount(action);
  const description = pickDescription(action);
  const ts = generateTimestamp();
  return `${ts} || ${userId} || ${action} || ${amount.toFixed(2)} || ${description}`;
}

// ─── Entry point ──────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  // Ensure data directory exists
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });

  const writeStream = fs.createWriteStream(OUTPUT_PATH, { encoding: "utf-8" });

  console.log(`Generating ${TOTAL_LINES.toLocaleString()} log lines → ${OUTPUT_PATH}`);

  let written = 0;

  function writeLine(line: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ok = writeStream.write(line + "\n", (err) =>
        err ? reject(err) : resolve(),
      );
      // If the internal buffer is full, wait for drain before continuing
      if (!ok) {
        writeStream.once("drain", resolve);
      }
    });
  }

  for (let i = 0; i < TOTAL_LINES; i++) {
    const userId = `USR_${String(randInt(1, 500)).padStart(3, "0")}`;
    // ~8% of lines inject a suspicious pattern to give Claude something to flag
    const line =
      Math.random() < 0.08
        ? generateSuspiciousLine(userId)
        : generateNormalLine(userId);

    await writeLine(line);
    written++;

    if (written % 10_000 === 0) {
      console.log(`  ${written.toLocaleString()} / ${TOTAL_LINES.toLocaleString()} lines written`);
    }
  }

  await new Promise<void>((resolve, reject) => {
    writeStream.end((err: Error | null | undefined) =>
      err ? reject(err) : resolve(),
    );
  });

  const stats = fs.statSync(OUTPUT_PATH);
  console.log(
    `Done. File size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`,
  );
}

main().catch((err) => {
  console.error("Generator failed:", err);
  process.exit(1);
});

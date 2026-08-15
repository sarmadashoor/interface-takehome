/**
 * Token and cost accounting.
 *
 * The thesis this project rests on is "discovery pays once, replay pays
 * nothing, forever". That should be a number in the evidence, not a claim in a
 * write-up — so discovery records what it spent and replay records zeros, and
 * the two sit side by side in the same shape.
 *
 * Pure: no I/O, no clock, no SDK. The adapter counts tokens; this prices them.
 */

/** Zero usage. Replay reports exactly this — see `REPLAY_USAGE`. */
export interface PlannerUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export const ZERO_USAGE: PlannerUsage = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};

/**
 * ⚠️ POINT-IN-TIME FIGURES — captured 2026-08-14. These WILL go stale.
 *
 * This is the only place rates appear in the codebase; nothing else hardcodes a
 * price. Published list prices, USD per million tokens. Cache multipliers are
 * the standard ones: a 5-minute cache write costs 1.25x base input, a cache
 * read 0.1x base input.
 *
 * If a figure here disagrees with current published pricing, this table is
 * wrong and the pricing page is right.
 */
export const RATE_TABLE_CAPTURED_AT = "2026-08-14";

export interface ModelRate {
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
}

export const RATES: Record<string, ModelRate> = {
  "claude-opus-5": { inputPerMTok: 5, outputPerMTok: 25 },
};

const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

export interface CostBreakdown {
  model: string;
  rateTableCapturedAt: string;
  /** Present and false when the model is not in the table — cost is then null
   *  rather than silently zero, because an unknown price is not a free one. */
  rateKnown: boolean;
  usage: PlannerUsage;
  usd: {
    input: number | null;
    output: number | null;
    cacheWrite: number | null;
    cacheRead: number | null;
    total: number | null;
  };
}

const round = (n: number): number => Number(n.toFixed(6));

export function priceUsage(model: string, usage: PlannerUsage): CostBreakdown {
  const rate = RATES[model];
  if (rate === undefined) {
    return {
      model,
      rateTableCapturedAt: RATE_TABLE_CAPTURED_AT,
      rateKnown: false,
      usage,
      usd: { input: null, output: null, cacheWrite: null, cacheRead: null, total: null },
    };
  }

  const perTokIn = rate.inputPerMTok / 1_000_000;
  const perTokOut = rate.outputPerMTok / 1_000_000;

  const input = round(usage.inputTokens * perTokIn);
  const output = round(usage.outputTokens * perTokOut);
  const cacheWrite = round(usage.cacheCreationInputTokens * perTokIn * CACHE_WRITE_MULTIPLIER);
  const cacheRead = round(usage.cacheReadInputTokens * perTokIn * CACHE_READ_MULTIPLIER);

  return {
    model,
    rateTableCapturedAt: RATE_TABLE_CAPTURED_AT,
    rateKnown: true,
    usage,
    usd: { input, output, cacheWrite, cacheRead, total: round(input + output + cacheWrite + cacheRead) },
  };
}

/**
 * What replay costs, always.
 *
 * Not a placeholder and not an approximation: `.dependency-cruiser.cjs` forbids
 * src/domain/replay/** from importing the Planner port, so a replay run cannot
 * reach a model even by mistake. The zeros are a structural consequence, which
 * is why they are worth recording next to discovery's real numbers.
 */
export const REPLAY_USAGE: PlannerUsage = ZERO_USAGE;

export function replayCost(model = "(none — replay makes no model calls)"): CostBreakdown {
  return {
    model,
    rateTableCapturedAt: RATE_TABLE_CAPTURED_AT,
    rateKnown: true,
    usage: REPLAY_USAGE,
    usd: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 },
  };
}

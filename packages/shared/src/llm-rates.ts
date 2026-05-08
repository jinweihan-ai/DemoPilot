// LLM API pricing config for cost reporting in the side panel.
//
// Eng review decision 4A: BYO-key transparency. Show estimated + actual cost
// per demo. Rates here are USD per million tokens, last updated 2026-05-04.
//
// TODOS.md #5 tracks the maintenance of these values.

export interface ModelRate {
  /** Provider identifier matching env var prefix (ANTHROPIC_API_KEY, OPENAI_API_KEY). */
  provider: "anthropic" | "openai";
  /** Display name shown in side panel. */
  name: string;
  /** USD per 1M input tokens. */
  inputUsdPerMTok: number;
  /** USD per 1M output tokens. */
  outputUsdPerMTok: number;
  /** True if this model supports computer-use (screenshot + actions) tool. */
  supportsComputerUse: boolean;
}

export const MODEL_RATES: Record<string, ModelRate> = {
  // Anthropic — computer-use capable
  "claude-sonnet-4-5": {
    provider: "anthropic",
    name: "Claude Sonnet 4.5",
    inputUsdPerMTok: 3.0,
    outputUsdPerMTok: 15.0,
    supportsComputerUse: true,
  },
  "claude-sonnet-4-6": {
    provider: "anthropic",
    name: "Claude Sonnet 4.6",
    inputUsdPerMTok: 3.0,
    outputUsdPerMTok: 15.0,
    supportsComputerUse: true,
  },
  "claude-opus-4-7": {
    provider: "anthropic",
    name: "Claude Opus 4.7",
    inputUsdPerMTok: 15.0,
    outputUsdPerMTok: 75.0,
    supportsComputerUse: true,
  },

  // OpenAI — computer-use capable
  "computer-use-preview": {
    provider: "openai",
    name: "OpenAI Computer Use",
    inputUsdPerMTok: 3.0,
    outputUsdPerMTok: 12.0,
    supportsComputerUse: true,
  },
};

// Track which unknown model IDs we've already warned about so a 30-step
// agent loop doesn't print 30 identical warnings.
const warnedModelIds = new Set<string>();

/**
 * Compute USD cost from token counts. If the model isn't in
 * MODEL_RATES, print a one-time warning to stderr and fall back to
 * a sensible default (Claude Sonnet rates). Better to over-estimate
 * cost than silently report $0 — a $0 print on a $1+ run is exactly
 * the kind of "I think it's free" mistake that turns into a billing
 * surprise later.
 */
export function costUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const rate = MODEL_RATES[modelId];
  if (!rate) {
    if (!warnedModelIds.has(modelId)) {
      warnedModelIds.add(modelId);
      const fallback = MODEL_RATES["claude-sonnet-4-6"]!;
      // eslint-disable-next-line no-console
      console.warn(
        `[demopilot] unknown model "${modelId}" — cost reporting is ` +
          `using ${fallback.name} rates as an approximation. Add this ` +
          `model to packages/shared/src/llm-rates.ts to silence this warning.`,
      );
      return (
        (inputTokens / 1_000_000) * fallback.inputUsdPerMTok +
        (outputTokens / 1_000_000) * fallback.outputUsdPerMTok
      );
    }
    const fallback = MODEL_RATES["claude-sonnet-4-6"]!;
    return (
      (inputTokens / 1_000_000) * fallback.inputUsdPerMTok +
      (outputTokens / 1_000_000) * fallback.outputUsdPerMTok
    );
  }
  return (
    (inputTokens / 1_000_000) * rate.inputUsdPerMTok +
    (outputTokens / 1_000_000) * rate.outputUsdPerMTok
  );
}

/** Format a USD cost as user-facing string. */
export function formatCost(usd: number): string {
  if (usd < 0.01) return `<$0.01`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

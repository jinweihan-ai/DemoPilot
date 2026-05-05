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

/** Compute USD cost from token counts. */
export function costUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const rate = MODEL_RATES[modelId];
  if (!rate) return 0;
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

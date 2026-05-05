// LLM client abstraction for the agent loop.
//
// Eng review decision 1A: TS-native. We use Anthropic computer-use as default
// and OpenAI computer-use as alternative. Both are configured to receive a
// screenshot + the running action history and emit ONE Action per turn.
//
// The orchestrator calls nextAction() in a loop; the cinematographer animates
// + executes each action; the orchestrator captures the post-action state
// (screenshot + DOM digest) and feeds it back. Repeat until "done" action.
//
// The LLM never executes a click directly. It DECIDES the action; the
// orchestrator executes. This keeps the cinematography layer between the
// LLM and Playwright.

import type { Action } from "demopilot-shared";

export interface LLMRequest {
  /** Original user instruction (e.g., "Demo inviting a team member"). */
  goal: string;
  /** Current page URL. */
  pageUrl: string;
  /** Screenshot (base64-encoded PNG, viewport size). */
  screenshotPng: string;
  /** Brief DOM accessibility digest (optional, may be empty for v0). */
  domDigest?: string;
  /** Actions taken so far (for context). */
  history: ReadonlyArray<Action>;
}

export interface LLMResponse {
  action: Action;
  /** Tokens used in this call (for cost reporting per eng review 4A). */
  usage: { inputTokens: number; outputTokens: number };
  /** Identifier of the model that produced this response. */
  modelId: string;
}

export interface LLMClient {
  readonly modelId: string;
  /** Decide the next action given current state. */
  nextAction(request: LLMRequest): Promise<LLMResponse>;
}

/**
 * Pick a client based on environment variables. Anthropic preferred if
 * ANTHROPIC_API_KEY is set; falls back to OpenAI if OPENAI_API_KEY is set.
 * Throws DemoPilotError NO_LLM_AVAILABLE if neither is configured.
 *
 * TODO Day 1: implement AnthropicClient and OpenAIClient.
 */
export function pickClient(env: NodeJS.ProcessEnv): LLMClient {
  // TODO Day 1: implement
  throw new Error("pickClient not yet implemented");
  void env;
}

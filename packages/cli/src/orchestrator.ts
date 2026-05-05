// The agent loop. Owns Playwright, drives the LLM client + cinematographer,
// produces the final mp4.
//
// Eng review architecture (post-pivot):
//   1. Acquire profile lock at ~/.demopilot/profile/.demopilot.lock
//   2. Launch Playwright with userDataDir = dedicated profile (headed first
//      run on a domain, headless if logged in)
//   3. Navigate to target URL
//   4. Pre-flight login check via profile.isLoggedIn / profile.ensureLoggedIn
//   5. Install cinematographer (cursor overlay init script)
//   6. Start Playwright video recording
//   7. Agent loop:
//        a. Capture screenshot + page URL
//        b. llmClient.nextAction({goal, pageUrl, screenshotPng, history})
//        c. cinematographer.perform(page, action) — animate + execute
//        d. Append to history
//        e. Loop until action.action === 'done' or hard step cap (default 30)
//   8. Stop recording (Playwright produces .webm)
//   9. ffmpegPipeline.encodeVideo({webm, mp4, timeline, format})
//   10. Release profile lock
//   11. Return mp4 path + cost summary

import type { Action, ActionTiming } from "demopilot-shared";

export interface RunRequest {
  /** Natural-language instruction from the user. */
  goal: string;
  /** Target SaaS URL. */
  targetUrl: string;
  /** Output format. v1: "youtube". TikTok 9:16 deferred. */
  format: "youtube" | "tiktok";
  /** Output file path (mp4). */
  outputPath: string;
  /** Override profile dir. Default: ~/.demopilot/profile. */
  profileDir?: string;
  /** Hard cap on agent-loop iterations. Default 30. */
  maxSteps?: number;
}

export interface RunResult {
  mp4Path: string;
  /** Total wall-clock time of the run in seconds. */
  durationSeconds: number;
  /** Per-action timing for debugging / progress UI. */
  timeline: ReadonlyArray<ActionTiming>;
  /** Cost breakdown for BYO-key transparency (eng review 4A). */
  cost: {
    inputTokens: number;
    outputTokens: number;
    usd: number;
    modelId: string;
  };
}

/**
 * Run a demo end-to-end. Single entry point used by both:
 *   - the CLI (`demopilot run`) directly
 *   - the daemon's HTTP /run handler (v1)
 *
 * Throws DemoPilotError on any structured failure (selector not found,
 * profile locked, login timeout, ffmpeg failure, etc). Caller serializes
 * to JSON for HTTP transport.
 *
 * TODO Day 1: implement skeleton (lock + Playwright launch + agent loop)
 * TODO Day 2: integrate cinematographer + ffmpeg pipeline
 */
export async function runDemo(request: RunRequest): Promise<RunResult> {
  // TODO Day 1-2: implement
  throw new Error("runDemo not yet implemented");
  void request;
}

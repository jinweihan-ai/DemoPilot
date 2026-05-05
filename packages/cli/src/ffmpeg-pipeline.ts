// ffmpeg post-processing: webm → mp4 + caption burn-in.
//
// Eng review decision: pinned bitrate per format (16:9 default for v1).
//   YouTube/Twitter: H.264, 8 Mbps, 30fps (16:9)
//   TikTok 9:16 deferred to v1.1
//
// Pipeline:
//   1. Playwright records video to /tmp as .webm
//   2. We feed that webm + caption timeline to ffmpeg
//   3. Output: <prefix>.mp4 with drawtext-burned captions, H.264, mp4 container
//
// Caption rendering: ffmpeg drawtext filter with `enable='between(t,start,end)'`
// expression per caption. Captions sanitized for drawtext metacharacters
// (`:`, `\\`, `%`, `'`).

import type { ActionTiming } from "demopilot-shared";

export type OutputFormat = "youtube" | "tiktok";

export interface EncodeRequest {
  /** Path to source webm produced by Playwright. */
  webmPath: string;
  /** Path to output mp4. */
  mp4Path: string;
  /** Action timeline for caption burn-in. */
  timeline: ReadonlyArray<ActionTiming>;
  /** Output format (v1: youtube only; tiktok deferred). */
  format: OutputFormat;
}

export interface EncodeResult {
  mp4Path: string;
  /** Duration of output video in seconds. */
  durationSeconds: number;
  /** Output file size in bytes. */
  fileSize: number;
}

/**
 * Encode the recorded webm + captions into a polished mp4.
 *
 * Throws DemoPilotError FFMPEG_FAILED on encoding failure.
 * Throws DemoPilotError FFMPEG_NOT_FOUND if the bundled ffmpeg-static binary
 * is missing (shouldn't happen since it's an npm dep, but defend anyway).
 *
 * Implementation uses child_process.spawn with array args (NEVER shell strings)
 * to prevent injection from caption text per eng review (1B + 2B from prior
 * recorder eng review which still applies).
 *
 * TODO Day 2: implement.
 */
export async function encodeVideo(req: EncodeRequest): Promise<EncodeResult> {
  // TODO Day 2: implement
  throw new Error("encodeVideo not yet implemented");
  void req;
}

/**
 * Sanitize a caption string for ffmpeg drawtext filter. Escapes `:`, `\\`,
 * `%`, and `'` per ffmpeg docs.
 */
export function escapeDrawText(caption: string): string {
  return caption
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/:/g, "\\:")
    .replace(/%/g, "\\%");
}

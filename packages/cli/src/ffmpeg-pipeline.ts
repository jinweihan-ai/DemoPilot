// ffmpeg post-processing: webm → mp4 + caption burn-in.
//
// Eng review decisions:
//   - Pinned encoding: H.264, 8 Mbps, 30fps, 16:9 default for v1
//   - drawtext for caption burn with `enable='between(t,start,end)'`
//   - spawn() with array args (NEVER shell strings) prevents injection
//
// Pipeline:
//   1. Playwright produces .webm at viewport size, no audio
//   2. ffmpeg input: -i input.webm
//   3. drawtext filter chain — one drawtext per caption, gated by enable= expr
//   4. Output: H.264 mp4, yuv420p (broad compat), pinned bitrate per format

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import ffmpegStatic from "ffmpeg-static";
import type { ActionTiming } from "demopilot-shared";
import { Errors, DemoPilotError } from "demopilot-shared";

export type OutputFormat = "youtube" | "tiktok";

const FORMAT_BITRATES: Record<OutputFormat, string> = {
  youtube: "8M",
  tiktok: "5M",
};

export interface EncodeRequest {
  webmPath: string;
  mp4Path: string;
  timeline: ReadonlyArray<ActionTiming>;
  format: OutputFormat;
  /** Override caption font size. Default 28 (works at 720p). */
  fontSize?: number;
}

export interface EncodeResult {
  mp4Path: string;
  durationSeconds: number;
  fileSize: number;
}

/**
 * Escape a caption string for ffmpeg drawtext. Special chars:
 *   `\\` (escape itself), `:` (filter separator), `'` (quote), `%` (variable).
 */
export function escapeDrawText(caption: string): string {
  return caption
    .replace(/\\/g, "\\\\\\\\")
    .replace(/'/g, "\\\\'")
    .replace(/:/g, "\\\\:")
    .replace(/%/g, "\\\\%");
}

/**
 * Derive a caption string from an action's intent (what the LLM said it
 * was doing) or a sensible fallback from the action shape.
 */
function captionFor(timing: ActionTiming): string {
  const a = timing.action;
  if (a.intent && a.intent.length > 0) return a.intent;
  switch (a.action) {
    case "click":
      return `Click ${truncate(a.selector, 40)}`;
    case "type":
      return `Type "${truncate(a.value, 30)}"`;
    case "scroll":
      return `Scroll ${a.direction}`;
    case "hover":
      return `Hover ${truncate(a.selector, 40)}`;
    case "navigate":
      return `Open ${a.url}`;
    case "wait":
      return "";
    case "select":
      return `Select ${truncate(a.value, 30)}`;
    case "key":
      return `Press ${a.key}`;
    case "upload": {
      const filename = a.path.split("/").pop() ?? a.path;
      return `Upload ${truncate(filename, 32)}`;
    }
    case "done":
      return "";
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/**
 * Build the ffmpeg drawtext filter chain. One drawtext per caption,
 * each gated by `enable='between(t,start,end)'` so captions only
 * appear during their action's timing window.
 *
 * Format: lower-third — black bar with rounded-feeling padding, white
 * sans-serif text, 28px at 720p.
 */
function buildDrawtextChain(
  timeline: ReadonlyArray<ActionTiming>,
  fontSize: number,
): string {
  const filters: string[] = [];
  for (const t of timeline) {
    const caption = captionFor(t);
    if (!caption) continue;

    const startSec = (t.startMs / 1000).toFixed(3);
    const endSec = (t.endMs / 1000).toFixed(3);
    const text = escapeDrawText(caption);

    // Lower-third: black box with white text, 56px from bottom, centered.
    // box=1 + boxborderw=14 makes a padded background.
    const drawtext = [
      "drawtext=",
      `text='${text}'`,
      `:fontsize=${fontSize}`,
      `:fontcolor=white`,
      `:box=1`,
      `:boxcolor=black@0.65`,
      `:boxborderw=14`,
      `:x=(w-text_w)/2`,
      `:y=h-(text_h+56)`,
      `:enable='between(t,${startSec},${endSec})'`,
    ].join("");
    filters.push(drawtext);
  }
  return filters.join(",");
}

export async function encodeVideo(req: EncodeRequest): Promise<EncodeResult> {
  if (!ffmpegStatic) throw Errors.ffmpegNotFound();

  const fontSize = req.fontSize ?? 28;
  const filterChain = buildDrawtextChain(req.timeline, fontSize);
  const bitrate = FORMAT_BITRATES[req.format];

  const args: string[] = [
    "-y", // overwrite output
    "-i", req.webmPath,
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-b:v", bitrate,
    "-maxrate", bitrate,
    "-bufsize", "16M",
    "-pix_fmt", "yuv420p", // broad compatibility (Twitter, Discord, etc)
    "-r", "30", // 30 fps
    "-an", // no audio for v1
    "-movflags", "+faststart",
  ];

  if (filterChain.length > 0) {
    args.splice(args.indexOf("-i") + 2, 0, "-vf", filterChain);
  }

  args.push(req.mp4Path);

  await runFfmpeg(ffmpegStatic, args);

  const fileStat = await stat(req.mp4Path);
  const duration = await probeDuration(ffmpegStatic, req.mp4Path);

  return {
    mp4Path: req.mp4Path,
    durationSeconds: duration,
    fileSize: fileStat.size,
  };
}

function runFfmpeg(bin: string, args: ReadonlyArray<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => {
      reject(
        new DemoPilotError({
          code: "FFMPEG_FAILED",
          userMessage: "Failed to run ffmpeg.",
          retryHint: "manual",
          context: { stderr: err.message },
          cause: err,
        }),
      );
    });
    proc.on("close", (exitCode) => {
      if (exitCode === 0) {
        resolve();
      } else {
        reject(Errors.ffmpegFailed(stderr));
      }
    });
  });
}

/** Get duration of a media file via ffmpeg stderr parsing. */
function probeDuration(bin: string, path: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(bin, ["-i", path, "-hide_banner"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    proc.on("close", () => {
      const m = stderr.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
      if (!m) return resolve(0);
      const h = Number(m[1]);
      const min = Number(m[2]);
      const s = Number(m[3]);
      resolve(h * 3600 + min * 60 + s);
    });
  });
}

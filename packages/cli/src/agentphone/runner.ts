// Walkthrough runner — replays a pre-recorded DemoPilot recipe and
// returns a public URL to the resulting mp4.
//
// For HACKATHON SCOPE the mp4 is written to a local public dir (e.g.
// /tmp/demopilot-public) and served by the same HTTP server that handles
// AgentPhone webhooks. URL becomes http://<server-host>/videos/<file>.
//
// Production would upload to R2/S3 + return a signed URL. That swap is
// a 10-line change in the upload() function below.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";

/** Where rendered mp4s live until served. Same dir the HTTP server
 *  exposes under /videos/. Lives in ~/.demopilot/ so it survives
 *  OS tmpdir cleanups (which can wipe /var/folders mid-day on macOS).
 *  Important for stage day where the cache + prewarmed mp4s must
 *  outlive a server restart. */
export const PUBLIC_VIDEO_DIR = join(
  homedir(),
  ".demopilot",
  "public-videos",
);

export interface RenderOptions {
  /** Path to a DemoPilot script JSON (a recipe). */
  scriptPath: string;
  /** Output format. */
  format?: "youtube" | "tiktok";
  /** Override recording viewport. */
  viewport?: string;
  /** Voice provider. */
  voiceProvider?: "say" | "openai";
  /** Voice name. */
  voice?: string;
  /** Background music file path. */
  musicPath?: string;
  /** Public base URL of the local HTTP server (used to build the
   *  returned video URL). E.g. "https://<your-ngrok>.ngrok.io" or
   *  "http://localhost:7321". */
  publicBaseUrl: string;
}

export interface RenderResult {
  /** Public URL pointing at the rendered mp4, built from
   *  publicBaseUrl + filename. */
  videoUrl: string;
  /** Just the filename portion (basename of localPath). Suitable for
   *  caching — compose the full URL at SMS-send time from this +
   *  the server's current publicBaseUrl. */
  videoFilename: string;
  /** Local filesystem path (for cleanup later). */
  localPath: string;
  /** Wall-clock duration of the render in ms. */
  renderMs: number;
}

/**
 * Run `demopilot run` against the given recipe and produce a public
 * URL. The CLI is invoked as a child process so we get the full
 * cinematographer + ffmpeg + voiceover pipeline without re-implementing
 * the orchestration in-process.
 */
export async function renderRecipe(opts: RenderOptions): Promise<RenderResult> {
  await mkdir(PUBLIC_VIDEO_DIR, { recursive: true });
  const filename = `${Date.now()}-${randomBytes(4).toString("hex")}.mp4`;
  const localPath = join(PUBLIC_VIDEO_DIR, filename);

  // Resolve the path to our own CLI entrypoint. We're being imported
  // from the same `dist` tree, so `cli.js` is two levels up from
  // dist/agentphone/.
  const here = dirname(fileURLToPath(import.meta.url));
  const cliEntry = resolve(here, "..", "cli.js");

  const args = [
    cliEntry,
    "run",
    "--script", opts.scriptPath,
    "--out", localPath,
    "--format", opts.format ?? "tiktok",
  ];
  if (opts.viewport) args.push("--viewport", opts.viewport);
  if (opts.voiceProvider) {
    args.push("--voiceover");
    args.push("--voice-provider", opts.voiceProvider);
    if (opts.voice) args.push("--voice", opts.voice);
  }
  if (opts.musicPath) args.push("--music", opts.musicPath);

  const startedAt = Date.now();
  await runChild(process.execPath, args);
  const renderMs = Date.now() - startedAt;

  const videoUrl = `${opts.publicBaseUrl.replace(/\/$/, "")}/videos/${filename}`;
  return { videoUrl, videoFilename: filename, localPath, renderMs };
}

/**
 * Spawn a child process and resolve when it exits 0 / reject on
 * non-zero. Streams stderr through to our stderr so render logs
 * are visible while it runs.
 */
function runChild(bin: string, args: ReadonlyArray<string>): Promise<void> {
  return new Promise((resolveFn, reject) => {
    const proc = spawn(bin, args, {
      stdio: ["ignore", "inherit", "inherit"],
      // Inherit env so ANTHROPIC_API_KEY / OPENAI_API_KEY / etc. pass through
      env: process.env,
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolveFn();
      else reject(new Error(`demopilot run exited with code ${code}`));
    });
  });
}

// Re-export rename so dispatcher can move files atomically into the
// public dir if needed.
export { rename };

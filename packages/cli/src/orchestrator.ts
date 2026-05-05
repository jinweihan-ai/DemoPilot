// The agent loop. Owns Playwright, drives the LLM client + cinematographer,
// produces the final mp4.
//
// Day 1 (now): scripted action mode. Takes a hardcoded action list (from
// --script JSON), launches Playwright, runs each action with cinematography,
// saves a webm. No LLM yet.
//
// Day 2: ffmpeg post-processing (caption burn).
// Days 3-7: LLM agent loop replaces scripted mode; daemon shell wraps this.

import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Action, ActionTiming } from "demopilot-shared";
import { DemoPilotError } from "demopilot-shared";
import { chromium, type BrowserContext, type Page } from "playwright";
import { createCinematographer } from "./cinematographer.js";
import { encodeVideo } from "./ffmpeg-pipeline.js";

export interface RunRequest {
  /** Natural-language goal. Day 1: used only as a label, not consumed. */
  goal: string;
  /** Output mp4 path (or webm in Day 1, before ffmpeg pipeline lands). */
  outputPath: string;
  /** Output format. v1: "youtube" only. */
  format: "youtube" | "tiktok";
  /** Override profile dir. Default: ~/.demopilot/profile. */
  profileDir?: string;
  /** Hard cap on agent-loop iterations. Default 30. */
  maxSteps?: number;
  /**
   * Day 1 only: hardcoded action script. Bypasses LLM. Used to validate
   * the cinematography moat before integrating the agent loop.
   */
  scriptedActions?: ReadonlyArray<Action>;
  /**
   * Directory to save downloaded files into. Default: ~/Desktop. Any
   * download event triggered during the run is captured + saved here
   * with its suggested filename. Set to `null` to ignore downloads.
   */
  downloadDir?: string | null;
}

export interface RunResult {
  /** Path to the produced video file (.webm in Day 1, .mp4 in Day 2+). */
  videoPath: string;
  /** Total wall-clock time of the run in seconds. */
  durationSeconds: number;
  /** Per-action timing for debugging / progress UI. */
  timeline: ReadonlyArray<ActionTiming>;
  /** Files downloaded during the run, saved to downloadDir. */
  downloads: ReadonlyArray<{ filename: string; savedTo: string }>;
}

const DEFAULT_PROFILE_DIR = join(homedir(), ".demopilot", "profile");

const VIEWPORT_BY_FORMAT = {
  youtube: { width: 1280, height: 720 },
  tiktok: { width: 405, height: 720 },
} as const;

export async function runDemo(request: RunRequest): Promise<RunResult> {
  if (!request.scriptedActions || request.scriptedActions.length === 0) {
    throw new DemoPilotError({
      code: "UNSUPPORTED_ACTION",
      userMessage:
        "Day 1 requires --script <actions.json>. LLM agent loop ships Day 2.",
      retryHint: "never",
    });
  }

  const profileDir = request.profileDir ?? DEFAULT_PROFILE_DIR;
  const viewport = VIEWPORT_BY_FORMAT[request.format];
  const startedAt = Date.now();

  await mkdir(profileDir, { recursive: true });
  await mkdir(dirname(resolve(request.outputPath)), { recursive: true });

  // Playwright records video into a directory. We collect the produced webm
  // and rename it to the requested output path after closing the context.
  const videoDir = join(profileDir, "..", "videos", `${Date.now()}`);
  await mkdir(videoDir, { recursive: true });

  let context: BrowserContext | null = null;

  try {
    // Use launchPersistentContext so the dedicated profile owns its own
    // session lifecycle (cookies, localStorage). Headed mode is the v1
    // default per design — user sees the demo running. headless is also
    // fine for v0 smoke tests.
    context = await chromium.launchPersistentContext(profileDir, {
      headless: process.env["DEMOPILOT_HEADLESS"] === "1",
      viewport,
      recordVideo: { dir: videoDir, size: viewport },
      args: [
        "--disable-blink-features=AutomationControlled",
        // Keep the install banner clean; not strictly necessary.
        "--no-default-browser-check",
        "--no-first-run",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
    });

    // Hide the navigator.webdriver flag for basic stealth (eng review 1A
    // stealth config; full stealth plugin is TODO #2).
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });

    // Capture downloads to the configured directory. Default: ~/Desktop.
    // Set downloadDir = null to ignore downloads entirely.
    // Note: `download` events fire on Page, not BrowserContext, so we hook
    // every page in the context (current + future).
    const downloads: Array<{ filename: string; savedTo: string }> = [];
    const downloadDir =
      request.downloadDir === null
        ? null
        : request.downloadDir ?? join(homedir(), "Desktop");
    if (downloadDir !== null) {
      await mkdir(downloadDir, { recursive: true });
      const wireDownloads = (p: Page): void => {
        p.on("download", async (download) => {
          try {
            const filename = download.suggestedFilename();
            const savedTo = join(downloadDir, filename);
            await download.saveAs(savedTo);
            downloads.push({ filename, savedTo });
          } catch {
            // Best-effort; don't fail the run on a download save error.
          }
        });
      };
      context.on("page", wireDownloads);
      for (const p of context.pages()) wireDownloads(p);
    }

    // Surface page-side errors and console output to the CLI for debugging.
    if (process.env["DEMOPILOT_DEBUG"] === "1") {
      const wirePage = (p: Page): void => {
        p.on("console", (msg) =>
          console.log("[page console]", msg.type(), msg.text()),
        );
        p.on("pageerror", (err) =>
          console.error("[page error]", err.message),
        );
      };
      context.on("page", wirePage);
      // Also hook the existing initial page.
      for (const p of context.pages()) wirePage(p);
    }

    const cinematographer = createCinematographer();
    // Register the cursor init script BEFORE any page navigation so it
    // injects on the first goto. addInitScript on the context applies to
    // every page in it.
    await cinematographer.install(context);

    const page: Page =
      context.pages()[0] ?? (await context.newPage());

    for (const action of request.scriptedActions) {
      await cinematographer.perform(page, action);
      if (action.action === "done") break;
    }

    // Closing the context flushes the video to disk.
    await context.close();
    context = null;

    // Find the generated webm. Playwright names it deterministically per
    // Page; in practice with one page it's the only file in videoDir.
    const { readdir } = await import("node:fs/promises");
    const files = await readdir(videoDir);
    const webm = files.find((f) => f.endsWith(".webm"));
    if (!webm) {
      throw new DemoPilotError({
        code: "FFMPEG_FAILED",
        userMessage:
          "Playwright did not produce a video file. Recording may have failed.",
        retryHint: "manual",
      });
    }

    const webmPath = join(videoDir, webm);
    const finalPath = resolve(request.outputPath);
    const timeline = cinematographer.getTimeline();

    // ffmpeg pass: webm → mp4 with drawtext caption burn (eng review 2A
    // for caption sanitization, format-specific bitrates).
    if (finalPath.endsWith(".webm")) {
      // Caller wants the raw webm (no ffmpeg pass). Day 1 default for
      // smoke testing.
      const { rename } = await import("node:fs/promises");
      await rename(webmPath, finalPath);
    } else {
      await encodeVideo({
        webmPath,
        mp4Path: finalPath,
        timeline,
        format: request.format,
      });
      // Clean up the source webm now that we have the mp4.
      await rm(webmPath, { force: true }).catch(() => {});
    }

    // Best-effort cleanup of the per-run video directory.
    await rm(videoDir, { recursive: true, force: true }).catch(() => {});

    return {
      videoPath: finalPath,
      durationSeconds: (Date.now() - startedAt) / 1000,
      timeline,
      downloads,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

/** Load and parse an action script JSON file. */
export async function loadActionScript(
  path: string,
): Promise<ReadonlyArray<Action>> {
  const raw = await readFile(resolve(path), "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Action script must be a JSON array of Action objects");
  }
  return parsed as Action[];
}

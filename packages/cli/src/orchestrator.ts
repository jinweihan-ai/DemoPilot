// Two-pass orchestration. The product is split deliberately:
//
//   Pass 1 — recordScript()    goal + URL  →  script.json
//     LLM-driven discovery. Drives Playwright with NO cinematography
//     and NO video recording; pure scripting. Saves the action sequence
//     it settles on as a wrapper-format JSON file.
//
//   Pass 2 — runDemo()          script.json + format  →  video.mp4
//     Replays the recorded actions with full cinematography (cursor
//     animation, faux chrome bar, dropdown overlays, click ripples) and
//     the ffmpeg post-pass (auto-trim, captions, 9:16 letterbox, music).
//     No LLM cost, no variance — same script always produces the same
//     video.
//
// The split lets users iterate cheaply on the rendering side (format,
// music, viewport) without burning API tokens, and lets them hand-edit
// scripts to tweak captions or fix selectors before rendering.

import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Action, ActionTiming } from "demopilot-shared";
import { costUsd, DemoPilotError, Errors } from "demopilot-shared";
import { chromium, type BrowserContext, type Page } from "playwright";
import { createCinematographer } from "./cinematographer.js";
import { encodeVideo } from "./ffmpeg-pipeline.js";
import { createLLMSession, pickClient } from "./llm-client.js";

export interface RunRequest {
  /**
   * Optional label printed in logs. The action script itself drives the
   * run; the goal here is purely cosmetic and may come from the script's
   * metadata or the CLI for nicer log output.
   */
  goal?: string;
  /** Output mp4 (or .webm to skip the ffmpeg pass). */
  outputPath: string;
  /** Output format preset. */
  format: "youtube" | "tiktok";
  /** Override profile dir. Default: ~/.demopilot/profile. */
  profileDir?: string;
  /**
   * Action script to render. Required. Use `recordScript()` to produce
   * one from a natural-language goal + URL via the LLM agent loop.
   */
  scriptedActions: ReadonlyArray<Action>;
  /**
   * Directory to save downloaded files into. Default: ~/Desktop. Any
   * download event triggered during the run is captured + saved here
   * with its suggested filename. Set to `null` to ignore downloads.
   */
  downloadDir?: string | null;
  /**
   * Suppress live progress logging to stderr. Default: false (CLI mode
   * shows logs). Daemon mode will set this true and report progress
   * via SSE instead.
   */
  quiet?: boolean;
  /**
   * Trim this many milliseconds off the beginning of the recording in
   * the ffmpeg pass. Captures the dead air between Chrome launch and
   * the first action. If undefined, the orchestrator picks a sensible
   * default — the time elapsed before the first action perform begins.
   */
  trimStartMs?: number;
  /**
   * Optional path to a music track to mix into the output. Looped if
   * shorter than video, faded in over 1.5s, mixed at low volume.
   */
  musicPath?: string;
  /**
   * Generate a TTS voiceover for each caption and mix into the audio
   * track. Each action's `intent` is read aloud at the action's
   * start time.
   */
  voiceover?: boolean;
  /**
   * TTS provider:
   *   "say"    — macOS `say` (free, offline). Try Premium voices like
   *              "Ava (Premium)" for near-human quality.
   *   "openai" — OpenAI TTS API (cross-platform, ~$0.02/demo).
   *              Requires OPENAI_API_KEY.
   * Default: "say".
   */
  voiceProvider?: "say" | "openai";
  /**
   * Voice name. For `say`: e.g. "Allison", "Ava (Premium)".
   * For openai: alloy / echo / fable / onyx / nova / shimmer.
   */
  voice?: string;
  /** Speaking rate in WPM. `say` only. Default 175. */
  voiceRate?: number;
  /** Use OpenAI's higher-quality `tts-1-hd` model (~2× cost, ~2× time). */
  voiceHd?: boolean;
  /**
   * Explicit recording viewport. Overrides the format default AND
   * disables the auto-probe content-width detection. Use when you
   * know the right size for the page (e.g. `{ width: 900, height: 720 }`
   * for a site whose desktop layout is ~860px wide).
   */
  viewportOverride?: { width: number; height: number };
}

/**
 * Pass-1 input: the LLM-driven discovery pass. Takes a natural-language
 * goal + URL, returns the action sequence the agent settled on. No
 * cinematography, no video — pure scripting.
 */
export interface RecordRequest {
  /** Natural-language description of the demo (becomes the LLM's goal). */
  goal: string;
  /** URL the agent navigates to before the first turn. */
  startUrl: string;
  /** Where to write the resulting script JSON. */
  outputPath: string;
  /** Override profile dir. Default: ~/.demopilot/profile. */
  profileDir?: string;
  /** Hard cap on agent-loop iterations. Default 30. */
  maxSteps?: number;
  /** Suppress live progress logging to stderr. Default false. */
  quiet?: boolean;
  /**
   * Optional absolute path to the demo target's source code. When set,
   * the agent gets `search_code` and `read_file` tools so it can ground
   * selectors in real component code instead of guessing from the
   * accessibility digest. Massively improves reliability on dynamic
   * SaaS pages where the digest doesn't show every possible state.
   */
  sourceRoot?: string;
}

export interface RecordResult {
  /** Path the script was written to. */
  scriptPath: string;
  /** Actions the agent settled on (also serialized to scriptPath). */
  actions: ReadonlyArray<Action>;
  /** Wall-clock recording time. */
  durationSeconds: number;
  /** LLM cost summary. */
  cost: {
    inputTokens: number;
    outputTokens: number;
    usd: number;
    modelId: string;
  };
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
  /** LLM cost summary (agent mode only; null in scripted mode). */
  cost: {
    inputTokens: number;
    outputTokens: number;
    usd: number;
    modelId: string;
  } | null;
}

const DEFAULT_PROFILE_DIR = join(homedir(), ".demopilot", "profile");

// Default recording viewport per format. We always start from a desktop
// size so the demo shows the page's actual desktop layout (complete
// content, real UX — not the responsive-mobile squish).
//
// For tiktok we then PROBE the page below: many SaaS marketing pages have
// 200-400px of side whitespace at 1280px width; shrinking the viewport
// to the actual content extent makes the page fill more of the 9:16
// canvas after letterbox. For youtube we keep the full 1280×720 because
// shrinking only adds side bars to a 16:9 canvas — worse than the
// page's natural margins.
const VIEWPORT_BY_FORMAT = {
  youtube: { width: 1280, height: 720 },
  tiktok: { width: 1280, height: 720 },
} as const;

/**
 * Probe the page to find its actual content extent in the initial
 * viewport, then return a target viewport that crops out unused
 * side whitespace. Run in a throwaway headless browser BEFORE the
 * recording context launches (recordVideo.size is fixed at context
 * creation, so we have to commit to a viewport up front).
 *
 * Buffer of 60px each side of detected content so the page has
 * breathing room — and so a hover/dropdown that pops slightly outside
 * the detected box doesn't get clipped. Min 800 to keep desktop
 * layout (most sites use 768px as the mobile breakpoint). Max =
 * baseline (never widen past format default).
 */
async function probeContentWidth(
  url: string,
  baseline: { width: number; height: number },
  log: LogFn,
): Promise<{ width: number; height: number }> {
  const probeStart = Date.now();
  log(`probing ${new URL(url).hostname} content width…`);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: baseline });
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    // Let async layout (web fonts, hydration, hero images) settle. 800ms
    // is enough for typical SaaS landing pages without dragging the
    // pre-record budget.
    await page.waitForTimeout(800);

    const contentWidth: number = await page.evaluate((vh) => {
      // We want the bounds of *actual visible content*, not the layout
      // containers wrapping it. The page's <body> and section wrappers
      // typically span the full viewport with empty side margins —
      // measuring those would tell us the page is "full width" even
      // when the real content is a 640px centered card.
      //
      // So we measure two things:
      //   1. Text nodes: actual rendered text rectangle via Range
      //      (not the parent block's full-width box).
      //   2. Atomic visual elements: img/svg/button/input/select/etc.
      //
      // Then return the union extent.
      let minLeft = Infinity;
      let maxRight = -Infinity;
      const consider = (r: DOMRect): void => {
        if (r.width < 4 || r.height < 4) return;
        if (r.top > vh || r.bottom < 0) return;
        if (r.left < 0 || r.right > 1e6) return; // skip pathological boxes
        if (r.left < minLeft) minLeft = r.left;
        if (r.right > maxRight) maxRight = r.right;
      };

      // 1. Text nodes — use Range to get the actual line-box rect, not
      //    the parent block's full-width rect.
      const tw = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode: (n) =>
            n.nodeValue && n.nodeValue.trim().length > 0
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_REJECT,
        },
      );
      const range = document.createRange();
      let node: Node | null;
      while ((node = tw.nextNode())) {
        const parent = node.parentElement;
        if (!parent) continue;
        const cs = getComputedStyle(parent);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        if (parseFloat(cs.opacity) === 0) continue;
        try {
          range.selectNode(node);
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length; i++) {
            consider(rects[i] as DOMRect);
          }
        } catch {
          /* selectNode can throw on detached nodes; ignore */
        }
      }

      // 2. Atomic visual / interactive elements.
      const visualSelector =
        "img, svg, video, canvas, button, input, select, textarea, " +
        "a:not(:empty), [role='button'], [role='link'], [role='img']";
      const visualEls = Array.from(
        document.querySelectorAll<HTMLElement>(visualSelector),
      );
      for (const el of visualEls) {
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        if (parseFloat(cs.opacity) === 0) continue;
        consider(el.getBoundingClientRect() as DOMRect);
      }

      if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) {
        return document.documentElement.clientWidth;
      }
      return Math.ceil(maxRight - minLeft);
    }, baseline.height);

    const target = Math.min(
      baseline.width,
      Math.max(800, contentWidth + 120), // +60px each side
    );
    const elapsed = ((Date.now() - probeStart) / 1000).toFixed(1);
    if (target < baseline.width) {
      log(
        `content ~${contentWidth}px → viewport ${target}×${baseline.height} (saved ${baseline.width - target}px of whitespace, probe ${elapsed}s)`,
      );
    } else {
      log(
        `content ~${contentWidth}px fills ${baseline.width}px — keeping default viewport (probe ${elapsed}s)`,
      );
    }
    return { width: target, height: baseline.height };
  } finally {
    await browser.close();
  }
}

/** First navigate URL in the action list, if any — used as the probe target. */
function firstNavigateUrl(
  actions: ReadonlyArray<Action> | undefined,
): string | undefined {
  if (!actions) return undefined;
  for (const a of actions) {
    if (a.action === "navigate") return a.url;
  }
  return undefined;
}

/**
 * Live progress logger. Writes to stderr (so it doesn't pollute stdout
 * for any future piping use case) with a wall-clock-since-start prefix
 * so the user can see where time is going. The orchestrator emits these
 * at every meaningful phase boundary; by default ON in CLI mode, OFF in
 * the (future) daemon mode where progress is reported via SSE instead.
 */
type LogFn = (msg: string) => void;

function makeLogger(startMs: number, enabled: boolean): LogFn {
  if (!enabled) return () => {};
  return (msg: string) => {
    const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
    process.stderr.write(`[demopilot +${elapsed}s] ${msg}\n`);
  };
}

function describeActionShort(action: Action): string {
  switch (action.action) {
    case "click":
      return `click ${action.selector}`;
    case "type":
      return `type "${action.value.length > 20 ? action.value.slice(0, 20) + "…" : action.value}" into ${action.selector}`;
    case "select":
      return `select "${action.value}" from ${action.selector}`;
    case "scroll":
      return `scroll ${action.direction} ${action.amount}px`;
    case "hover":
      return `hover ${action.selector}`;
    case "navigate":
      return `navigate ${action.url}`;
    case "wait":
      return `wait ${action.ms}ms`;
    case "key":
      return `press ${action.key}`;
    case "upload":
      return `upload ${action.path.split("/").pop()}`;
    case "done":
      return "done";
  }
}

export async function runDemo(request: RunRequest): Promise<RunResult> {
  if (!request.scriptedActions || request.scriptedActions.length === 0) {
    throw new DemoPilotError({
      code: "UNSUPPORTED_ACTION",
      userMessage:
        "runDemo requires a script. Use `recordScript()` (or the `record` CLI command) first to generate one from a natural-language goal.",
      retryHint: "never",
    });
  }

  const profileDir = request.profileDir ?? DEFAULT_PROFILE_DIR;
  const startedAt = Date.now();
  const log = makeLogger(startedAt, !request.quiet);

  // Pick a recording viewport. Order of precedence:
  //   1. Explicit --viewport override (skip probe)
  //   2. tiktok format with a known startUrl → auto-probe to remove
  //      side whitespace (gets us a bigger video inside the 9:16 canvas)
  //   3. Default for the format
  let viewport: { width: number; height: number } =
    VIEWPORT_BY_FORMAT[request.format];
  const probeUrl = firstNavigateUrl(request.scriptedActions);
  if (request.viewportOverride) {
    viewport = request.viewportOverride;
    log(`viewport ${viewport.width}×${viewport.height} (--viewport override)`);
  } else if (request.format === "tiktok" && probeUrl) {
    try {
      viewport = await probeContentWidth(probeUrl, viewport, log);
    } catch (err) {
      log(
        `probe failed (using default ${viewport.width}×${viewport.height}): ${(err as Error).message}`,
      );
    }
  }

  await mkdir(profileDir, { recursive: true });
  await mkdir(dirname(resolve(request.outputPath)), { recursive: true });

  // Playwright records video into a directory. We collect the produced webm
  // and rename it to the requested output path after closing the context.
  const videoDir = join(profileDir, "..", "videos", `${Date.now()}`);
  await mkdir(videoDir, { recursive: true });

  let context: BrowserContext | null = null;

  try {
    log(`launching Chrome with profile ${profileDir}…`);
    const launchStart = Date.now();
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

    log(`Chrome ready (${((Date.now() - launchStart) / 1000).toFixed(1)}s)`);

    // Hide the navigator.webdriver flag for basic stealth (eng review 1A
    // stealth config; full stealth plugin is TODO #2).
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });

    // Cinematographer comes first because the download handler below
    // captures it in a closure to flash the faux download bar.
    const cinematographer = createCinematographer();
    // Register the cursor + chrome-bar init script BEFORE any page
    // navigation so it injects on the first goto. addInitScript on the
    // context applies to every page in it.
    await cinematographer.install(context);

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
            // Flash the faux download bar so the viewer sees the file land.
            cinematographer.showDownload(p, filename).catch(() => {});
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

    const page: Page =
      context.pages()[0] ?? (await context.newPage());

    const scripted = request.scriptedActions;
    for (let i = 0; i < scripted.length; i++) {
      const action = scripted[i] as Action;
      log(`step ${i + 1}/${scripted.length} → ${describeActionShort(action)}`);
      const performStart = Date.now();
      await cinematographer.perform(page, action);
      log(
        `step ${i + 1}/${scripted.length} ✓ (${((Date.now() - performStart) / 1000).toFixed(1)}s)`,
      );
      if (action.action === "done") break;
    }

    log("closing browser + flushing recorded video…");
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
      // Auto-compute trim if the caller didn't specify one. Cuts the
      // Chrome-launch + first-paint dead air before the first user-
      // visible action. Leave a 500ms lead-in so the cut isn't jarring.
      const computedTrim =
        request.trimStartMs !== undefined
          ? request.trimStartMs
          : timeline.length > 0
          ? Math.max(0, Math.min(timeline[0]!.endMs - 500, 4000))
          : 0;
      if (computedTrim > 0) {
        log(`auto-trim ${(computedTrim / 1000).toFixed(1)}s of dead air from start`);
      }
      if (request.voiceover) {
        const voiceCount = timeline.filter(
          (t) =>
            t.action.intent !== undefined &&
            t.action.intent.length > 0 &&
            t.action.action !== "done",
        ).length;
        log(`generating TTS voiceover for ${voiceCount} captions…`);
      }
      log("encoding mp4 + burning captions via ffmpeg…");
      const ffStart = Date.now();
      await encodeVideo({
        webmPath,
        mp4Path: finalPath,
        timeline,
        format: request.format,
        trimStartMs: computedTrim,
        ...(request.musicPath !== undefined && { musicPath: request.musicPath }),
        ...(request.voiceover !== undefined && { voiceover: request.voiceover }),
        ...(request.voiceProvider !== undefined && {
          voiceProvider: request.voiceProvider,
        }),
        ...(request.voice !== undefined && { voice: request.voice }),
        ...(request.voiceRate !== undefined && { voiceRate: request.voiceRate }),
        ...(request.voiceHd !== undefined && { voiceHd: request.voiceHd }),
      });
      log(`ffmpeg done (${((Date.now() - ffStart) / 1000).toFixed(1)}s)`);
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
      cost: null,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

/**
 * Pass-1: LLM-driven discovery. Drives the page via the agent loop and
 * returns the action sequence the agent settled on. No cinematography,
 * no video recording, no ffmpeg — just figuring out *what* to do.
 *
 * The resulting JSON can be replayed any number of times via runDemo()
 * with no further LLM cost or variance.
 */
export async function recordScript(
  request: RecordRequest,
): Promise<RecordResult> {
  const llmClient = pickClient(process.env);
  // Persistent multi-turn session — the model sees its own prior
  // reasoning + previous tool results across turns, instead of getting
  // a fresh stateless prompt each step.
  const session = createLLMSession();
  const profileDir = request.profileDir ?? DEFAULT_PROFILE_DIR;
  const maxSteps = request.maxSteps ?? 30;
  const startedAt = Date.now();
  const log = makeLogger(startedAt, !request.quiet);

  await mkdir(profileDir, { recursive: true });
  await mkdir(dirname(resolve(request.outputPath)), { recursive: true });

  log(`launching Chrome (probe pass) with profile ${profileDir}…`);
  const launchStart = Date.now();
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: process.env["DEMOPILOT_HEADLESS"] === "1",
    viewport: { width: 1280, height: 720 },
    // No recordVideo: this pass is pure scripting.
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-default-browser-check",
      "--no-first-run",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
  });
  log(`Chrome ready (${((Date.now() - launchStart) / 1000).toFixed(1)}s)`);

  // Stealth flag (matching runDemo).
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());

    // First navigate. Always emit it as the opening action so the saved
    // script is replayable from the URL alone. Wrapped in a single
    // retry: this navigate is OUTSIDE the agent retry loop, so a
    // transient slow-cold-start would otherwise kill the run before
    // the LLM gets a chance to do anything.
    const openIntent = `Open ${new URL(request.startUrl).hostname}`;
    log(`navigating to ${request.startUrl}…`);
    const navStart = Date.now();
    const openAction: Action = {
      action: "navigate",
      url: request.startUrl,
      intent: openIntent,
    };
    try {
      await performActionRaw(page, openAction);
    } catch (err) {
      log(
        `first navigate failed (${(err as Error).message.split("\n")[0]}); retrying once…`,
      );
      await performActionRaw(page, openAction);
    }
    log(`navigated (${((Date.now() - navStart) / 1000).toFixed(1)}s)`);

    const recordedActions: Action[] = [openAction];
    const history: Array<{ action: Action; success: boolean; error?: string }> =
      [{ action: openAction, success: true }];
    let totalInput = 0;
    let totalOutput = 0;
    let modelId = "";
    let consecutiveFailures = 0;
    const MAX_CONSECUTIVE_FAILURES = 3;

    for (let step = 0; step < maxSteps; step++) {
      log(`step ${step + 1}/${maxSteps} — thinking…`);
      const turnStart = Date.now();

      const screenshotBuf = await page.screenshot({
        type: "png",
        fullPage: false,
      });
      const screenshotBase64 = screenshotBuf.toString("base64");
      const a11yDigest = await captureAccessibilityDigest(page);

      const response = await llmClient.nextAction(session, {
        goal: request.goal,
        pageUrl: page.url(),
        screenshotBase64,
        accessibilityDigest: a11yDigest,
        history,
        stepIndex: step,
        maxSteps,
        ...(request.sourceRoot !== undefined && {
          sourceRoot: request.sourceRoot,
        }),
      });
      const llmMs = Date.now() - turnStart;
      totalInput += response.usage.inputTokens;
      totalOutput += response.usage.outputTokens;
      modelId = response.modelId;

      log(
        `step ${step + 1}/${maxSteps} → ${describeActionShort(response.action)} ` +
          `(LLM: ${(llmMs / 1000).toFixed(1)}s, ${response.usage.inputTokens}+${response.usage.outputTokens} tok)` +
          (response.action.intent
            ? `\n              "${response.action.intent}"`
            : ""),
      );

      try {
        const performStart = Date.now();
        await performActionRaw(page, response.action);
        log(
          `step ${step + 1}/${maxSteps} ✓ ` +
            `(${((Date.now() - performStart) / 1000).toFixed(1)}s)`,
        );
        recordedActions.push(response.action);
        history.push({ action: response.action, success: true });
        consecutiveFailures = 0;
        if (response.action.action === "done") break;
      } catch (err) {
        if (
          DemoPilotError.isDemoPilotError(err) &&
          (err.code === "SELECTOR_NOT_FOUND" ||
            err.code === "PLAYWRIGHT_TIMEOUT")
        ) {
          consecutiveFailures++;
          log(
            `step ${step + 1}/${maxSteps} ✗ ${err.userMessage} ` +
              `(failures in a row: ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES})`,
          );
          history.push({
            action: response.action,
            success: false,
            error: err.userMessage,
          });
          // Note: failed actions are NOT pushed into recordedActions —
          // the saved script is the *successful* path only.
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            throw new DemoPilotError({
              code: "PLAYWRIGHT_TIMEOUT",
              userMessage: `Agent stalled: ${MAX_CONSECUTIVE_FAILURES} consecutive selector errors. Last: ${err.userMessage}`,
              retryHint: "manual",
              context: { lastError: err.context, history },
            });
          }
          continue;
        }
        throw err;
      }
    }

    // Write the script file. Wrapper format: includes goal + startUrl
    // metadata so anyone reading the file later knows what it is.
    const scriptDoc = {
      $schema: "demopilot-script-v1",
      goal: request.goal,
      startUrl: request.startUrl,
      createdAt: new Date().toISOString(),
      modelId,
      costUsd: costUsd(modelId, totalInput, totalOutput),
      tokens: { input: totalInput, output: totalOutput },
      actions: recordedActions,
    };
    const finalPath = resolve(request.outputPath);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(finalPath, JSON.stringify(scriptDoc, null, 2) + "\n", "utf8");
    log(`wrote ${recordedActions.length}-action script → ${finalPath}`);

    return {
      scriptPath: finalPath,
      actions: recordedActions,
      durationSeconds: (Date.now() - startedAt) / 1000,
      cost: {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        usd: costUsd(modelId, totalInput, totalOutput),
        modelId,
      },
    };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Run a single Action via Playwright with no cinematography. Used in
 * the record (pass 1) flow where we just need the actions to *happen*
 * so the LLM can see the next page state — no cursor animations, no
 * dwell time, no overlays.
 *
 * Wraps any Playwright TimeoutError as `Errors.selectorNotFound` so
 * the agent loop's retry branch (which keys on `code ===
 * "SELECTOR_NOT_FOUND"`) actually fires. Otherwise a single bad
 * selector would kill the whole recording.
 */
async function performActionRaw(page: Page, action: Action): Promise<void> {
  try {
    switch (action.action) {
      case "click":
        await page.locator(action.selector).first().click({ timeout: 5000 });
        break;
      case "type":
        await page
          .locator(action.selector)
          .first()
          .fill(action.value, { timeout: 5000 });
        break;
      case "scroll":
        await page.mouse.wheel(
          action.direction === "right"
            ? action.amount
            : action.direction === "left"
              ? -action.amount
              : 0,
          action.direction === "down"
            ? action.amount
            : action.direction === "up"
              ? -action.amount
              : 0,
        );
        break;
      case "hover":
        await page.locator(action.selector).first().hover({ timeout: 5000 });
        break;
      case "navigate":
        await page.goto(action.url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        // Brief settle so client-side hydration finishes before the LLM probes.
        await page.waitForTimeout(400);
        break;
      case "wait":
        await page.waitForTimeout(action.ms);
        break;
      case "select":
        await page
          .locator(action.selector)
          .first()
          .selectOption(action.value, { timeout: 5000 });
        break;
      case "key":
        if (action.selector) {
          await page
            .locator(action.selector)
            .first()
            .press(action.key, { timeout: 5000 });
        } else {
          await page.keyboard.press(action.key);
        }
        break;
      case "upload":
        await performUploadRaw(page, action.selector, action.path);
        break;
      case "done":
        // No-op; signals end.
        break;
    }
  } catch (err) {
    // Convert any action-execution failure (timeout, invalid selector
    // syntax, element-not-attached, etc.) → SELECTOR_NOT_FOUND so the
    // agent recovery branch fires. Pass through DemoPilotErrors
    // unchanged. The 3-consecutive-failures cap in recordScript bails
    // out of truly-unrecoverable situations.
    if (DemoPilotError.isDemoPilotError(err)) throw err;
    if (err instanceof Error) {
      const sel =
        "selector" in action
          ? (action as { selector?: string }).selector ?? action.action
          : action.action;
      // Surface the underlying message to the LLM so it knows WHY the
      // selector failed (timeout vs syntax error vs not-a-file-input)
      // and can pick something different next turn.
      const reason = err.message.split("\n")[0]?.trim() ?? err.name;
      throw new DemoPilotError({
        code: "SELECTOR_NOT_FOUND",
        userMessage: `Couldn't ${action.action} "${sel}": ${reason}`,
        retryHint: "manual",
        context: { action: action.action, selector: sel },
        cause: err,
      });
    }
    throw err;
  }
}

/**
 * Upload helper that mirrors the cinematographer's smart resolution:
 * if the LLM-provided selector isn't itself an `<input type="file">`,
 * look for one as a descendant of that element, then anywhere on the
 * page. SaaS pages typically render a styled <button>/<div> with a
 * hidden file input as a sibling or descendant — the visible thing
 * is what's discoverable via accessibility, but only the input
 * accepts setInputFiles.
 */
async function performUploadRaw(
  page: Page,
  selector: string,
  filePath: string,
): Promise<void> {
  const userLocator = page.locator(selector).first();
  await userLocator
    .waitFor({ state: "attached", timeout: 5000 })
    .catch(() => {
      throw Errors.selectorNotFound(selector, 0);
    });

  const isFileInput = await userLocator
    .evaluate(
      (el) =>
        el instanceof HTMLInputElement && el.type.toLowerCase() === "file",
    )
    .catch(() => false);

  let inputLocator = userLocator;
  if (!isFileInput) {
    const descendant = userLocator.locator('input[type="file"]').first();
    if ((await descendant.count()) > 0) {
      inputLocator = descendant;
    } else {
      const pageWide = page.locator('input[type="file"]').first();
      if ((await pageWide.count()) === 0) {
        throw new DemoPilotError({
          code: "SELECTOR_NOT_FOUND",
          userMessage:
            `Upload target "${selector}" is not a file input and the ` +
            "page has no <input type=\"file\"> anywhere. The agent " +
            "should pick a different selector or check the page state.",
          retryHint: "manual",
          context: { selector },
        });
      }
      inputLocator = pageWide;
    }
  }

  await inputLocator.setInputFiles(filePath, { timeout: 5000 });
}

/**
 * Build a compact, LLM-friendly text summary of the page's interactive
 * elements (buttons, links, inputs, selects). Walks the DOM via
 * page.evaluate. Trimmed to a 200-line budget so we don't blow up input
 * tokens. Each line: `<role> "<name>"  [optional flags]`.
 */
async function captureAccessibilityDigest(page: Page): Promise<string> {
  try {
    const lines = await page.evaluate(() => {
      // This function body runs in the browser context, where DOM types
      // are available. The CLI's tsconfig doesn't include the DOM lib
      // (it's a Node project), so we type-erase via casts to keep tsc
      // happy without polluting the Node-side types.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type AnyEl = any;
      const MAX = 200;
      const MAX_NAME = 80;
      const out: string[] = [];

      function clip(s: string): string {
        const t = s.replace(/\s+/g, " ").trim();
        return t.length <= MAX_NAME ? t : t.slice(0, MAX_NAME - 1) + "…";
      }

      function isVisible(el: AnyEl): boolean {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        return true;
      }

      function nearbyLabel(el: AnyEl): string {
        // Sibling label: <div><label>Machine</label><select>…</select></div>
        const prev = el.previousElementSibling;
        if (prev && prev.tagName === "LABEL" && prev.textContent) {
          return prev.textContent;
        }
        // <label for="id">…</label>
        const id = el.id;
        if (id) {
          const lbl = document.querySelector(`label[for="${id}"]`);
          if (lbl?.textContent) return lbl.textContent;
        }
        // <label>…<select/>…</label>
        const parentLabel = el.closest("label");
        if (parentLabel?.textContent) {
          // Subtract the element's own text from the label's text.
          const own = el.textContent ?? "";
          const txt = parentLabel.textContent.replace(own, "").trim();
          if (txt) return txt;
        }
        return "";
      }

      function name(el: AnyEl): string {
        const aria = el.getAttribute("aria-label");
        if (aria) return aria;
        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const ref = document.getElementById(labelledBy);
          if (ref?.textContent) return ref.textContent;
        }
        const tag = el.tagName.toLowerCase();
        const label = nearbyLabel(el);
        if (tag === "input" || tag === "textarea") {
          const placeholder = el.getAttribute("placeholder");
          // For inputs: prefer label, fall back to placeholder.
          if (label) return placeholder ? `${label} (${placeholder})` : label;
          if (placeholder) return placeholder;
        }
        if (tag === "select") {
          // For selects: prefer the label; show the currently-selected
          // option text as a hint about what's there.
          const selectedText =
            el.options?.[el.selectedIndex]?.textContent?.trim() ?? "";
          if (label) {
            return selectedText ? `${label} (currently: ${selectedText})` : label;
          }
          return selectedText;
        }
        return el.textContent ?? "";
      }

      // Emit the HTML tag as the role (so the LLM picks selectors that
      // match real Playwright/CSS syntax). Fall back to explicit role for
      // semantic <div role="..."> patterns.
      function role(el: AnyEl): string {
        const tag = el.tagName.toLowerCase();
        if (tag === "a") return "a";
        if (tag === "button") return "button";
        if (tag === "input") {
          const t = (el.type ?? "").toLowerCase();
          return t ? `input[type=${t}]` : "input";
        }
        if (tag === "textarea") return "textarea";
        if (tag === "select") return "select";
        const explicit = el.getAttribute("role");
        if (explicit) return `${tag}[role=${explicit}]`;
        return tag;
      }

      const sel = "a[href], button, input, textarea, select, [role]";
      const seen = new Set<AnyEl>();
      const all: AnyEl[] = Array.from(document.querySelectorAll(sel));
      for (const el of all) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (out.length >= MAX) break;
        if (!isVisible(el)) continue;
        const r = role(el);
        if (r === "div" || r === "span") continue;
        const n = clip(name(el));
        const flags: string[] = [];
        if (el.disabled) flags.push("disabled");
        const valueRaw = el.value;
        const value =
          typeof valueRaw === "string" && valueRaw.length > 0
            ? ` value="${clip(valueRaw)}"`
            : "";
        const flagStr = flags.length > 0 ? ` [${flags.join(",")}]` : "";
        out.push(`  ${r} "${n}"${value}${flagStr}`);
      }
      return out;
    });
    return lines.length > 0
      ? lines.join("\n")
      : "(no interactive elements found)";
  } catch {
    return "(accessibility snapshot failed)";
  }
}

/**
 * Loaded script — actions plus any metadata the recording pass embedded
 * (goal + startUrl + cost). Backward compatible with the original bare
 * array format (which has no metadata).
 */
export interface LoadedScript {
  actions: ReadonlyArray<Action>;
  goal?: string;
  startUrl?: string;
  createdAt?: string;
  modelId?: string;
  costUsd?: number;
}

/**
 * Load and parse an action script JSON file. Accepts either:
 *   - bare JSON array of Action objects (legacy / hand-written)
 *   - wrapper object `{ goal, startUrl, actions, ... }` (produced by
 *     `recordScript()`)
 */
export async function loadActionScript(path: string): Promise<LoadedScript> {
  const raw = await readFile(resolve(path), "utf8");
  const parsed = JSON.parse(raw);

  if (Array.isArray(parsed)) {
    return { actions: parsed as Action[] };
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { actions?: unknown }).actions)
  ) {
    const obj = parsed as {
      actions: Action[];
      goal?: string;
      startUrl?: string;
      createdAt?: string;
      modelId?: string;
      costUsd?: number;
    };
    const result: LoadedScript = { actions: obj.actions };
    if (obj.goal !== undefined) result.goal = obj.goal;
    if (obj.startUrl !== undefined) result.startUrl = obj.startUrl;
    if (obj.createdAt !== undefined) result.createdAt = obj.createdAt;
    if (obj.modelId !== undefined) result.modelId = obj.modelId;
    if (obj.costUsd !== undefined) result.costUsd = obj.costUsd;
    return result;
  }
  throw new Error(
    "Action script must be a JSON array of Action objects, " +
      "or an object with an `actions` array.",
  );
}

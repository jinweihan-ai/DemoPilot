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
import { costUsd, DemoPilotError } from "demopilot-shared";
import {
  createDriver,
  probeContentWidth as probeContentWidthFn,
  type DriverKind,
  type UIDriver,
} from "./drivers/index.js";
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
  /**
   * Which platform driver to use. Default "playwright" (web Chromium).
   * "ios" and "android" route to native drivers (currently stubs —
   * see drivers/xcuitest.ts and drivers/uiautomator.ts).
   */
  driverKind?: DriverKind;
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
  /**
   * Which platform driver to use. Default "playwright" (web Chromium).
   * "ios" and "android" route to native drivers (currently stubs).
   */
  driverKind?: DriverKind;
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
 * side whitespace. Driver-side implementation lives in
 * drivers/playwright.ts; this is just the orchestrator-level wrapper
 * that adds logging.
 */
async function probeContentWidth(
  url: string,
  baseline: { width: number; height: number },
  log: LogFn,
): Promise<{ width: number; height: number }> {
  const probeStart = Date.now();
  log(`probing ${new URL(url).hostname} content width…`);
  const { contentWidth, targetWidth } = await probeContentWidthFn(url, baseline);
  const elapsed = ((Date.now() - probeStart) / 1000).toFixed(1);
  if (targetWidth < baseline.width) {
    log(
      `content ~${contentWidth}px → viewport ${targetWidth}×${baseline.height} (saved ${baseline.width - targetWidth}px of whitespace, probe ${elapsed}s)`,
    );
  } else {
    log(
      `content ~${contentWidth}px fills ${baseline.width}px — keeping default viewport (probe ${elapsed}s)`,
    );
  }
  return { width: targetWidth, height: baseline.height };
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

  // Per-run video dir; the driver writes its recording here and we
  // collect it after close.
  const videoDir = join(profileDir, "..", "videos", `${Date.now()}`);
  await mkdir(videoDir, { recursive: true });

  // Driver — currently always Playwright for run/render. iOS / Android
  // come later via the same factory. Cinematography ON for run-pass.
  const driver: UIDriver = createDriver(request.driverKind ?? "playwright");

  const downloads: Array<{ filename: string; savedTo: string }> = [];
  const downloadDir =
    request.downloadDir === null
      ? null
      : request.downloadDir ?? join(homedir(), "Desktop");
  driver.onDownload((info) => {
    downloads.push({ filename: info.filename, savedTo: info.savedTo });
  });

  try {
    log(`launching driver with profile ${profileDir}…`);
    const launchStart = Date.now();
    await driver.launch({
      profileDir,
      viewport,
      recordVideoDir: videoDir,
      cinematography: true,
      format: request.format,
      headless: process.env["DEMOPILOT_HEADLESS"] === "1",
      downloadDir,
    });
    log(`driver ready (${((Date.now() - launchStart) / 1000).toFixed(1)}s)`);

    const scripted = request.scriptedActions;
    for (let i = 0; i < scripted.length; i++) {
      const action = scripted[i] as Action;
      log(`step ${i + 1}/${scripted.length} → ${describeActionShort(action)}`);
      const performStart = Date.now();
      await driver.performWithCinematography(action);
      log(
        `step ${i + 1}/${scripted.length} ✓ (${((Date.now() - performStart) / 1000).toFixed(1)}s)`,
      );
      if (action.action === "done") break;
    }

    log("closing driver + flushing recorded video…");
    const closeResult = await driver.close();

    if (!closeResult.videoPath) {
      throw new DemoPilotError({
        code: "FFMPEG_FAILED",
        userMessage:
          "Driver did not produce a video file. Recording may have failed.",
        retryHint: "manual",
      });
    }

    const webmPath = closeResult.videoPath;
    const finalPath = resolve(request.outputPath);
    // Map driver's ActionTimingRecord[] into the orchestrator's
    // ActionTiming[] type expected by encodeVideo. Same shape, different
    // module — keeping them separate so future drivers can extend without
    // shared/actions.ts churn.
    const timeline: ActionTiming[] = driver.getTimeline().map((t) => ({
      action: t.action,
      startMs: t.startMs,
      endMs: t.endMs,
      success: t.success,
    }));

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
      //
      // The cap (20s) covers cold-start SaaS pages — a Shopify dev
      // store hitting the API for the first time can take 12+ seconds
      // before the first contentful paint. A previous 4s cap left
      // 8-9s of white screen visible on the user's actual demo run.
      // 20s is enough for any reasonable cold-start while protecting
      // against pathological cases (e.g., a recipe that starts with
      // `wait 30000`).
      const computedTrim =
        request.trimStartMs !== undefined
          ? request.trimStartMs
          : timeline.length > 0
          ? Math.max(0, Math.min(timeline[0]!.endMs - 500, 20000))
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
    // Defensive close: if anything threw before our explicit close
    // above, make sure we don't leak the browser/sim/emulator.
    await driver.close().catch(() => {});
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

  // Driver: web for record-pass, ios/android via the same factory once
  // those drivers are implemented. Cinematography OFF for record-pass —
  // we want the actions to happen as fast as possible so the LLM can
  // see the next page state.
  const driver: UIDriver = createDriver(request.driverKind ?? "playwright");

  log(`launching driver (probe pass) with profile ${profileDir}…`);
  const launchStart = Date.now();
  await driver.launch({
    profileDir,
    viewport: { width: 1280, height: 720 },
    cinematography: false,
    format: "youtube", // doesn't matter for record (no video); pick one
    headless: process.env["DEMOPILOT_HEADLESS"] === "1",
    downloadDir: null,
  });
  log(`driver ready (${((Date.now() - launchStart) / 1000).toFixed(1)}s)`);

  try {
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
      await driver.performRaw(openAction);
    } catch (err) {
      log(
        `first navigate failed (${(err as Error).message.split("\n")[0]}); retrying once…`,
      );
      await driver.performRaw(openAction);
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

      const screenshotBuf = await driver.screenshot();
      const screenshotBase64 = screenshotBuf.toString("base64");
      const a11yDigest = await driver.accessibilityDigest();

      const response = await llmClient.nextAction(session, {
        goal: request.goal,
        pageUrl: driver.currentLocation(),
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
        await driver.performRaw(response.action);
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
    await driver.close().catch(() => {});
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

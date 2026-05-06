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
import { costUsd, DemoPilotError } from "demopilot-shared";
import { chromium, type BrowserContext, type Page } from "playwright";
import { createCinematographer } from "./cinematographer.js";
import { encodeVideo } from "./ffmpeg-pipeline.js";
import { pickClient, type LLMClient } from "./llm-client.js";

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
   * Starting URL for the agent loop. Required in agent mode (when
   * scriptedActions is not provided). The orchestrator navigates here
   * before the first LLM call.
   */
  startUrl?: string;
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

// Recording viewport per format. We always record at desktop size so the
// demo shows the page's actual desktop layout (complete content, real UX
// — not the responsive-mobile squish). The tiktok 9:16 framing happens
// in post via ffmpeg letterbox, NOT by forcing the browser into a tiny
// portrait viewport that breaks the page's layout.
const VIEWPORT_BY_FORMAT = {
  youtube: { width: 1280, height: 720 },
  tiktok: { width: 1280, height: 720 },
} as const;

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
  const isAgentMode =
    !request.scriptedActions || request.scriptedActions.length === 0;
  if (isAgentMode && !request.startUrl) {
    throw new DemoPilotError({
      code: "UNSUPPORTED_ACTION",
      userMessage:
        "Agent mode requires --url <starting-url>. Or pass --script <actions.json> for scripted mode.",
      retryHint: "never",
    });
  }

  let llmClient: LLMClient | null = null;
  if (isAgentMode) {
    llmClient = pickClient(process.env);
  }

  const maxSteps = request.maxSteps ?? 30;
  const profileDir = request.profileDir ?? DEFAULT_PROFILE_DIR;
  const viewport = VIEWPORT_BY_FORMAT[request.format];
  const startedAt = Date.now();
  const log = makeLogger(startedAt, !request.quiet);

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

    let totalInput = 0;
    let totalOutput = 0;
    let modelId = "";

    if (isAgentMode) {
      log(`navigating to ${request.startUrl as string}…`);
      const navStart = Date.now();
      // Navigate to the starting URL first. The LLM agent loop takes over
      // from there.
      await cinematographer.perform(page, {
        action: "navigate",
        url: request.startUrl as string,
        intent: `Open ${new URL(request.startUrl as string).hostname}`,
      });
      log(`navigated (${((Date.now() - navStart) / 1000).toFixed(1)}s)`);

      const history: Array<{ action: Action; success: boolean; error?: string }> = [];
      let consecutiveFailures = 0;
      const MAX_CONSECUTIVE_FAILURES = 3;

      for (let step = 0; step < maxSteps; step++) {
        log(`step ${step + 1}/${maxSteps} — thinking…`);
        const turnStart = Date.now();

        // Capture page state for the LLM.
        const screenshotBuf = await page.screenshot({ type: "png", fullPage: false });
        const screenshotBase64 = screenshotBuf.toString("base64");
        const a11yDigest = await captureAccessibilityDigest(page);

        const response = await (llmClient as LLMClient).nextAction({
          goal: request.goal,
          pageUrl: page.url(),
          screenshotBase64,
          accessibilityDigest: a11yDigest,
          history,
          stepIndex: step,
          maxSteps,
        });
        const llmMs = Date.now() - turnStart;
        totalInput += response.usage.inputTokens;
        totalOutput += response.usage.outputTokens;
        modelId = response.modelId;

        log(
          `step ${step + 1}/${maxSteps} → ${describeActionShort(response.action)} ` +
            `(LLM: ${(llmMs / 1000).toFixed(1)}s, ${response.usage.inputTokens}+${response.usage.outputTokens} tok)` +
            (response.action.intent ? `\n              "${response.action.intent}"` : ""),
        );

        try {
          const performStart = Date.now();
          await cinematographer.perform(page, response.action);
          log(
            `step ${step + 1}/${maxSteps} ✓ ` +
              `(action ${((Date.now() - performStart) / 1000).toFixed(1)}s)`,
          );
          history.push({ action: response.action, success: true });
          consecutiveFailures = 0;
          if (response.action.action === "done") break;
        } catch (err) {
          // Recoverable: selector errors. Tell the LLM, let it try again.
          if (
            DemoPilotError.isDemoPilotError(err) &&
            (err.code === "SELECTOR_NOT_FOUND" ||
              err.code === "PLAYWRIGHT_TIMEOUT")
          ) {
            consecutiveFailures++;
            log(
              `step ${step + 1}/${maxSteps} ✗ ${err.userMessage} (failures in a row: ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES})`,
            );
            history.push({
              action: response.action,
              success: false,
              error: err.userMessage,
            });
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
          // Unrecoverable: bubble up.
          throw err;
        }
      }
    } else {
      const scripted = request.scriptedActions as ReadonlyArray<Action>;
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
      log("encoding mp4 + burning captions via ffmpeg…");
      const ffStart = Date.now();
      await encodeVideo({
        webmPath,
        mp4Path: finalPath,
        timeline,
        format: request.format,
        trimStartMs: computedTrim,
        ...(request.musicPath !== undefined && { musicPath: request.musicPath }),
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
      cost: isAgentMode
        ? {
            inputTokens: totalInput,
            outputTokens: totalOutput,
            usd: costUsd(modelId, totalInput, totalOutput),
            modelId,
          }
        : null,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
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

#!/usr/bin/env node
import { stat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

import { Command } from "commander";
import { DemoPilotError, formatCost } from "demopilot-shared";
import {
  loadActionScript,
  recordScript,
  runDemo,
  type RecordResult,
  type RunResult,
} from "./orchestrator.js";

const program = new Command();

program
  .name("demopilot")
  .description(
    "Natural language → demo video. Pass 1 (record): goal + URL → script.json. " +
      "Pass 2 (run): script.json + format → video.mp4.",
  )
  .version("0.0.0");

// ---------------------------------------------------------------------------
// `demopilot record "<goal>" --url <url> --out <script.json>`
//
// Pass 1: discovery. Drives the page via the LLM agent loop and writes a
// replayable JSON script. No video, no cinematography — just figuring
// out the action sequence.
// ---------------------------------------------------------------------------
program
  .command("record")
  .description(
    "Discover an action sequence for a demo. The agent uses the LLM to " +
      "navigate the site and writes a replayable JSON script.",
  )
  .argument("<goal>", "natural-language description of the workflow to demo")
  .requiredOption("--url <url>", "starting URL for the agent")
  .option(
    "--out <path>",
    "output script path (.json)",
    "demo.demopilot.json",
  )
  .option("--profile <dir>", "DemoPilot Chrome profile dir")
  .option("--max-steps <n>", "hard cap on LLM iterations", "30")
  .option(
    "--source <path>",
    "absolute path to the demo target's source code. Enables search_code / read_file tools so the agent can ground selectors in real component code instead of guessing from the accessibility digest.",
  )
  .option(
    "--driver <kind>",
    "playwright (web Chromium, default) | ios (iOS Simulator, NOT YET IMPLEMENTED) | android (Android Emulator, NOT YET IMPLEMENTED)",
    "playwright",
  )
  .action(
    async (
      goal: string,
      opts: {
        url: string;
        out: string;
        profile?: string;
        maxSteps: string;
        source?: string;
        driver: string;
      },
    ) => {
      try {
        const sourceRoot = await resolveSourceRoot(opts.source);
        const driverKind = validateDriverKind(opts.driver);
        console.log(
          `[demopilot] recording "${goal}" starting at ${opts.url} (driver: ${driverKind})…`,
        );
        if (sourceRoot) {
          console.log(`[demopilot] source code available at ${sourceRoot}`);
        }
        const result = await recordScript({
          goal,
          startUrl: opts.url,
          outputPath: opts.out,
          maxSteps: Number(opts.maxSteps),
          driverKind,
          ...(opts.profile !== undefined && { profileDir: opts.profile }),
          ...(sourceRoot !== undefined && { sourceRoot }),
        });
        reportRecord(result);
      } catch (err) {
        die(err);
      }
    },
  );

// ---------------------------------------------------------------------------
// `demopilot run --script <path> --out <video.mp4>`
//
// Pass 2: render. Replays a previously-recorded script with full
// cinematography and ffmpeg post-processing. No LLM cost, no variance.
// ---------------------------------------------------------------------------
program
  .command("run")
  .description(
    "Render a recorded action script as a polished demo video.",
  )
  .requiredOption(
    "--script <path>",
    "path to a script JSON (produced by `demopilot record` or hand-written)",
  )
  .option("--out <path>", "output video path (.mp4 or .webm)", "demo.mp4")
  .option(
    "--format <preset>",
    "youtube (1280x720) | tiktok (1080x1920 vertical letterbox)",
    "youtube",
  )
  .option("--profile <dir>", "DemoPilot Chrome profile dir")
  .option(
    "--download-dir <dir>",
    "where to save files downloaded during the demo (default: ~/Desktop)",
  )
  .option(
    "--music <path>",
    "optional path to a music track (mp3/wav/m4a). Looped, faded in, mixed at low volume",
  )
  .option(
    "--trim <ms>",
    "ms to cut from the recording start (default: auto-detect dead air)",
  )
  .option(
    "--viewport <WxH>",
    "explicit recording viewport (e.g. 900x720). Default: 1280x720, with auto-probe shrinking for --format tiktok when the page has side whitespace",
  )
  .option(
    "--voiceover",
    "generate a TTS voiceover from each action's intent. Each caption is read aloud at the action's start time and mixed into the audio track. Default provider is macOS `say`; use --voice-provider openai for higher quality.",
  )
  .option(
    "--voice-provider <name>",
    "say (macOS, free, offline) | openai (cloud, ~$0.02/demo, cross-platform). Default: say.",
  )
  .option(
    "--voice <name>",
    "for say: e.g. \"Allison\", \"Ava (Premium)\" — list with `say -v '?'`. for openai: alloy/echo/fable/onyx/nova/shimmer (default: nova).",
  )
  .option(
    "--voice-rate <wpm>",
    "(say only) speaking rate in words per minute. Default 175.",
  )
  .option(
    "--voice-hd",
    "(openai only) use the higher-quality tts-1-hd model. ~2× cost, ~2× generation time, noticeably warmer voice.",
  )
  .option(
    "--driver <kind>",
    "playwright (web Chromium, default) | ios (iOS Simulator, NOT YET IMPLEMENTED) | android (Android Emulator, NOT YET IMPLEMENTED)",
    "playwright",
  )
  .action(
    async (opts: {
      script: string;
      out: string;
      format: "youtube" | "tiktok";
      profile?: string;
      downloadDir?: string;
      music?: string;
      trim?: string;
      viewport?: string;
      voiceover?: boolean;
      voiceProvider?: string;
      voice?: string;
      voiceRate?: string;
      voiceHd?: boolean;
      driver: string;
    }) => {
      try {
        const viewportOverride = parseViewport(opts.viewport);
        const driverKind = validateDriverKind(opts.driver);
        const loaded = await loadActionScript(opts.script);
        const label = loaded.goal ?? "demo";
        console.log(
          `[demopilot] running ${loaded.actions.length} actions for "${label}" (driver: ${driverKind})…`,
        );
        const result = await runDemo({
          outputPath: opts.out,
          format: opts.format,
          driverKind,
          ...(loaded.goal !== undefined && { goal: loaded.goal }),
          ...(opts.profile !== undefined && { profileDir: opts.profile }),
          scriptedActions: loaded.actions,
          ...(opts.downloadDir !== undefined && { downloadDir: opts.downloadDir }),
          ...(opts.music !== undefined && { musicPath: opts.music }),
          ...(opts.trim !== undefined && { trimStartMs: Number(opts.trim) }),
          ...(viewportOverride && { viewportOverride }),
          ...(opts.voiceover && { voiceover: true }),
          ...(opts.voiceProvider !== undefined && {
            voiceProvider: validateVoiceProvider(opts.voiceProvider),
          }),
          ...(opts.voice !== undefined && { voice: opts.voice }),
          ...(opts.voiceRate !== undefined && {
            voiceRate: Number(opts.voiceRate),
          }),
          ...(opts.voiceHd && { voiceHd: true }),
        });
        reportRun(result);
      } catch (err) {
        die(err);
      }
    },
  );

// ---------------------------------------------------------------------------
// Stubs for the v1 daemon + extension flow (Days 3-7).
// ---------------------------------------------------------------------------
program
  .command("serve")
  .description(
    "Start the AgentPhone webhook server. Receives inbound calls, " +
      "classifies questions, dispatches Shopify lookups or recipe renders, " +
      "and sends answer SMS. Required env: SHOPIFY_STORE_DOMAIN, " +
      "SHOPIFY_ADMIN_TOKEN, ANTHROPIC_API_KEY (classifier). Optional: " +
      "AGENTPHONE_API_KEY + AGENTPHONE_FROM_NUMBER (real SMS), " +
      "OPENAI_API_KEY (premium TTS for walkthrough videos).",
  )
  .option("--port <n>", "HTTP port to listen on", "7321")
  .option(
    "--public-url <url>",
    "Public base URL of this server (ngrok / cloudflared URL). Defaults to http://localhost:<port>.",
  )
  .option(
    "--questions <path>",
    "Path to the merchant's questions.json",
    "demos/pawprint-studio/questions.json",
  )
  .option("--format <preset>", "Default render format for walkthroughs", "tiktok")
  .option("--viewport <WxH>", "Render viewport for walkthroughs", "800x720")
  .option(
    "--voice-provider <name>",
    "TTS provider for walkthrough voiceover (say | openai)",
    "openai",
  )
  .option("--voice <name>", "TTS voice for walkthroughs", "nova")
  .option("--music <path>", "Background music file for walkthroughs")
  .action(async (opts: Record<string, string>) => {
    const shopDomain = process.env["SHOPIFY_STORE_DOMAIN"];
    const shopAdminToken = process.env["SHOPIFY_ADMIN_TOKEN"];
    if (!shopDomain || !shopAdminToken) {
      console.error(
        "[demopilot] serve requires SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN env vars.",
      );
      process.exit(2);
    }
    if (!process.env["ANTHROPIC_API_KEY"]) {
      console.error(
        "[demopilot] serve requires ANTHROPIC_API_KEY (used by the question classifier).",
      );
      process.exit(2);
    }
    const { startServer } = await import("./agentphone/server.js");
    const port = Number(opts["port"] ?? "7321");
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      console.error(`[demopilot] invalid --port: ${opts["port"]}`);
      process.exit(2);
    }
    const format = opts["format"];
    const voiceProvider = opts["voiceProvider"] ?? opts["voice-provider"];
    await startServer({
      port,
      ...(opts["publicUrl"] !== undefined && { publicBaseUrl: opts["publicUrl"] }),
      ...(opts["public-url"] !== undefined && { publicBaseUrl: opts["public-url"] }),
      questionsJsonPath: opts["questions"] ?? "demos/pawprint-studio/questions.json",
      shopDomain,
      shopAdminToken,
      renderDefaults: {
        ...(format === "youtube" || format === "tiktok" ? { format } : {}),
        ...(opts["viewport"] !== undefined && { viewport: opts["viewport"] }),
        ...(voiceProvider === "say" || voiceProvider === "openai"
          ? { voiceProvider }
          : {}),
        ...(opts["voice"] !== undefined && { voice: opts["voice"] }),
        ...(opts["music"] !== undefined && { musicPath: opts["music"] }),
      },
    });
    // Keep process alive — server is already listening.
  });

program
  .command("install")
  .description("Install the native messaging host (one-time, per Chrome profile).")
  .action(async () => {
    console.log("[demopilot] install not yet implemented (v1)");
    process.exit(0);
  });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parse a `WxH` string (e.g. "900x720") into { width, height }. Returns
 * undefined if the input is missing or malformed; the orchestrator then
 * falls back to format default + auto-probe.
 */
function parseViewport(
  raw: string | undefined,
): { width: number; height: number } | undefined {
  if (!raw) return undefined;
  const m = raw.match(/^(\d+)\s*[xX×]\s*(\d+)$/);
  if (!m) {
    console.error(
      `[demopilot] --viewport must look like "WxH" (e.g. 900x720). Got: ${raw}`,
    );
    process.exit(2);
  }
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (width < 320 || height < 240 || width > 3840 || height > 2160) {
    console.error(
      `[demopilot] --viewport ${width}x${height} is outside the sane range (320..3840 × 240..2160).`,
    );
    process.exit(2);
  }
  return { width, height };
}

/**
 * Validate the --source path. Returns an absolute path or undefined.
 * Exits the process if the user passed something that doesn't exist
 * or isn't a directory — better to fail fast than silently lose the
 * source-code grounding.
 */
async function resolveSourceRoot(
  raw: string | undefined,
): Promise<string | undefined> {
  if (!raw) return undefined;
  const abs = resolvePath(raw);
  let s;
  try {
    s = await stat(abs);
  } catch {
    console.error(`[demopilot] --source path not found: ${abs}`);
    process.exit(2);
  }
  if (!s.isDirectory()) {
    console.error(`[demopilot] --source must be a directory: ${abs}`);
    process.exit(2);
  }
  return abs;
}

/** Narrow string → DriverKind with a clean error message. */
function validateDriverKind(raw: string): "playwright" | "ios" | "android" {
  if (raw === "playwright" || raw === "ios" || raw === "android") return raw;
  console.error(
    `[demopilot] --driver must be "playwright", "ios", or "android". Got: ${raw}`,
  );
  process.exit(2);
}

/** Narrow string → "say" | "openai" with a clean error message. */
function validateVoiceProvider(raw: string): "say" | "openai" {
  if (raw === "say" || raw === "openai") return raw;
  console.error(
    `[demopilot] --voice-provider must be "say" or "openai". Got: ${raw}`,
  );
  process.exit(2);
}

function reportRecord(result: RecordResult): void {
  console.log(
    `\n[demopilot] recorded ${result.actions.length} actions in ${result.durationSeconds.toFixed(1)}s → ${result.scriptPath}`,
  );
  const { inputTokens, outputTokens, usd, modelId } = result.cost;
  console.log(
    `  $ ${formatCost(usd)} • ${inputTokens} in / ${outputTokens} out tokens • ${modelId}`,
  );
  console.log(
    `\n  Replay with:\n    demopilot run --script ${result.scriptPath} --out demo.mp4`,
  );
}

function reportRun(result: RunResult): void {
  // The orchestrator streams per-action lines live. This is just the
  // wrap-up summary printed AFTER the run.
  console.log(
    `\n[demopilot] done in ${result.durationSeconds.toFixed(1)}s → ${result.videoPath}`,
  );
  for (const d of result.downloads) {
    console.log(`  ↓ saved ${d.filename} → ${d.savedTo}`);
  }
}

function die(err: unknown): never {
  if (DemoPilotError.isDemoPilotError(err)) {
    console.error(`[demopilot] ${err.code}: ${err.userMessage}`);
    if (err.context) console.error("  context:", err.context);
  } else {
    console.error("[demopilot] error:", err);
  }
  process.exit(1);
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});

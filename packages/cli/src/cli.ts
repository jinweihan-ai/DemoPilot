#!/usr/bin/env node
import { Command } from "commander";
import { DemoPilotError, formatCost } from "demopilot-shared";
import { loadActionScript, runDemo, type RunResult } from "./orchestrator.js";

const program = new Command();

program
  .name("demopilot")
  .description(
    "Natural language to demo video — type one sentence, get a polished MP4.",
  )
  .version("0.0.0");

// `demopilot run "<goal>" --url <url>` (agent mode, requires ANTHROPIC_API_KEY)
// `demopilot run "<goal>" --script <actions.json>` (scripted mode)
program
  .command("run")
  .description("Run a demo end-to-end and produce a video.")
  .argument("<goal>", "natural-language description of the workflow to demo")
  .option(
    "--url <url>",
    "starting URL (required in agent mode; ignored in scripted mode)",
  )
  .option(
    "--script <path>",
    "path to a JSON file containing an array of Actions; bypasses the LLM",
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
    "--max-steps <n>",
    "agent-mode hard cap on LLM iterations",
    "30",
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
  .action(
    async (
      goal: string,
      opts: {
        url?: string;
        script?: string;
        out: string;
        format: "youtube" | "tiktok";
        profile?: string;
        downloadDir?: string;
        maxSteps: string;
        music?: string;
        trim?: string;
        viewport?: string;
      },
    ) => {
      try {
        const viewportOverride = parseViewport(opts.viewport);
        if (opts.script) {
          const actions = await loadActionScript(opts.script);
          console.log(
            `[demopilot] running ${actions.length} actions for "${goal}"…`,
          );
          const result = await runDemo({
            goal,
            outputPath: opts.out,
            format: opts.format,
            profileDir: opts.profile,
            scriptedActions: actions,
            ...(opts.downloadDir !== undefined && { downloadDir: opts.downloadDir }),
            ...(opts.music !== undefined && { musicPath: opts.music }),
            ...(opts.trim !== undefined && { trimStartMs: Number(opts.trim) }),
            ...(viewportOverride && { viewportOverride }),
          });
          reportResult(result);
          return;
        }

        if (!opts.url) {
          console.error(
            "[demopilot] agent mode requires --url <starting-url>. Or pass --script <actions.json> for scripted mode.",
          );
          process.exit(2);
        }

        console.log(
          `[demopilot] agent mode: "${goal}" starting at ${opts.url}`,
        );
        const result = await runDemo({
          goal,
          outputPath: opts.out,
          format: opts.format,
          profileDir: opts.profile,
          startUrl: opts.url,
          maxSteps: Number(opts.maxSteps),
          ...(opts.downloadDir !== undefined && { downloadDir: opts.downloadDir }),
          ...(viewportOverride && { viewportOverride }),
        });
        reportResult(result);
      } catch (err) {
        if (DemoPilotError.isDemoPilotError(err)) {
          console.error(`[demopilot] ${err.code}: ${err.userMessage}`);
          if (err.context) console.error("  context:", err.context);
        } else {
          console.error("[demopilot] error:", err);
        }
        process.exit(1);
      }
    },
  );

// `demopilot serve` — stub for Days 3-7.
program
  .command("serve")
  .description("Start the DemoPilot daemon (v1, called by the extension's native host).")
  .option("--port <n>", "preferred port (falls back to next free)", "7321")
  .option("--secret <s>", "shared secret for auth (set by native host)")
  .action(async (opts: Record<string, string>) => {
    console.log("[demopilot] serve not yet implemented (v1, Days 3-7)");
    console.log(opts);
    process.exit(0);
  });

// `demopilot install` — stub for Days 3-7.
program
  .command("install")
  .description("Install the native messaging host (one-time, per Chrome profile).")
  .action(async () => {
    console.log("[demopilot] install not yet implemented (v1)");
    process.exit(0);
  });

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

function reportResult(result: RunResult): void {
  // The orchestrator streams per-action lines live. This is just the
  // wrap-up summary printed AFTER the run.
  console.log(
    `\n[demopilot] done in ${result.durationSeconds.toFixed(1)}s → ${result.videoPath}`,
  );
  for (const d of result.downloads) {
    console.log(`  ↓ saved ${d.filename} → ${d.savedTo}`);
  }
  if (result.cost) {
    const { inputTokens, outputTokens, usd, modelId } = result.cost;
    console.log(
      `  $ ${formatCost(usd)} • ${inputTokens} in / ${outputTokens} out tokens • ${modelId}`,
    );
  }
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});

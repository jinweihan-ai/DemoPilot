#!/usr/bin/env node
import { Command } from "commander";
import { DemoPilotError } from "demopilot-shared";
import { loadActionScript, runDemo } from "./orchestrator.js";

const program = new Command();

program
  .name("demopilot")
  .description(
    "Natural language to demo video — type one sentence, get a polished MP4.",
  )
  .version("0.0.0");

// `demopilot run "<goal>" --script <actions.json> --out demo.webm`
//
// Day 1: --script JSON drives the demo (LLM agent loop ships Day 2+).
// `goal` is currently a label only.
program
  .command("run")
  .description("Run a demo end-to-end and produce a video.")
  .argument("<goal>", "natural-language description of the workflow to demo")
  .option(
    "--script <path>",
    "path to a JSON file containing an array of Actions (Day 1 mode)",
  )
  .option("--out <path>", "output video path", "demo.webm")
  .option("--format <preset>", "youtube | tiktok", "youtube")
  .option("--profile <dir>", "DemoPilot Chrome profile dir")
  .option(
    "--download-dir <dir>",
    "where to save files downloaded during the demo (default: ~/Desktop)",
  )
  .action(
    async (
      goal: string,
      opts: {
        script?: string;
        out: string;
        format: "youtube" | "tiktok";
        profile?: string;
        downloadDir?: string;
      },
    ) => {
      try {
        if (!opts.script) {
          console.error(
            "[demopilot] Day 1 requires --script <actions.json>. LLM mode ships Day 2.",
          );
          process.exit(2);
        }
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
        });
        console.log(
          `[demopilot] done in ${result.durationSeconds.toFixed(1)}s → ${result.videoPath}`,
        );
        for (const t of result.timeline) {
          const ms = (t.endMs - t.startMs).toFixed(0);
          const label = describeAction(t.action);
          const mark = t.success ? "✓" : "✗";
          console.log(`  ${mark} ${label} (${ms}ms)`);
        }
        for (const d of result.downloads) {
          console.log(`  ↓ saved ${d.filename} → ${d.savedTo}`);
        }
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

function describeAction(action: import("demopilot-shared").Action): string {
  switch (action.action) {
    case "click":
      return `click ${action.selector}`;
    case "type":
      return `type "${action.value}" into ${action.selector}`;
    case "scroll":
      return `scroll ${action.direction} ${action.amount}px`;
    case "hover":
      return `hover ${action.selector}`;
    case "navigate":
      return `navigate ${action.url}`;
    case "wait":
      return `wait ${action.ms}ms`;
    case "select":
      return `select ${action.value} in ${action.selector}`;
    case "key":
      return `press ${action.key}`;
    case "done":
      return "done";
  }
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});

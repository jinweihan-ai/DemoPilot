#!/usr/bin/env node
import { Command } from "commander";

const program = new Command();

program
  .name("demopilot")
  .description(
    "Natural language to demo video — type one sentence, get a polished MP4.",
  )
  .version("0.0.0");

// `demopilot run "<goal>" --url <url> --out <path>` — one-shot demo
// (used by Day-1-2 CLI prototype, also by the daemon under the hood)
program
  .command("run")
  .description("Run a demo end-to-end and produce an MP4.")
  .argument("<goal>", "natural-language description of the workflow to demo")
  .option("--url <url>", "target SaaS URL (must already exist in your DemoPilot profile)")
  .option("--out <path>", "output mp4 path", "demo.mp4")
  .option("--format <preset>", "output format: youtube | tiktok", "youtube")
  .option("--profile <dir>", "DemoPilot Chrome profile dir", undefined)
  .option("--max-steps <n>", "hard cap on agent-loop iterations", "30")
  .action(async (goal: string, opts: Record<string, string>) => {
    // TODO Day 1: dispatch to orchestrator.runDemo
    console.log("[demopilot] run", { goal, ...opts });
    console.log("[demopilot] orchestrator not yet implemented — see DESIGN.md");
    process.exit(0);
  });

// `demopilot serve` — start the long-running daemon (v1)
program
  .command("serve")
  .description("Start the DemoPilot daemon (v1, called by the extension's native host).")
  .option("--port <n>", "preferred port (falls back to next free)", "7321")
  .option("--secret <s>", "shared secret for auth (set by native host)")
  .action(async (opts: Record<string, string>) => {
    // TODO Days 3-7 (v1): dispatch to daemon.start
    console.log("[demopilot] serve not yet implemented (v1, Days 3-7)");
    console.log(opts);
    process.exit(0);
  });

// `demopilot install` — write the native messaging host manifest
program
  .command("install")
  .description("Install the native messaging host (one-time, per Chrome profile).")
  .action(async () => {
    // TODO Days 3-7 (v1): write platform-specific NMH manifest
    console.log("[demopilot] install not yet implemented (v1)");
    process.exit(0);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});

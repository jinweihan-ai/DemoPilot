#!/usr/bin/env node
import { Command } from "commander";

const program = new Command();

program
  .name("demopilot")
  .description("Replay recorded browser workflows into polished demo videos")
  .version("0.0.0");

program
  .command("replay")
  .description("Replay a recording and produce an MP4 + HTML viewer")
  .argument("<path>", "path to .demopilot.json recording")
  .option("--format <preset>", "output format: tiktok | youtube", "youtube")
  .option("--auth-file <path>", "Playwright storageState JSON for authenticated replay")
  .option("--output <path>", "output filename prefix", "demo")
  .option("--strict", "abort on first failed step (default: skip and continue)", false)
  .option("--ai", "enhance captions via OpenAI (requires OPENAI_API_KEY)", false)
  .action(async (path, opts) => {
    // TODO: Day 1-2 — implement replay engine per the eng review's spec
    console.log("[demopilot] replay placeholder", { path, opts });
    console.log("[demopilot] not yet implemented — see DESIGN.md and eng-review test plan");
    process.exit(0);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
// Pre-warm the answer cache + produce backup mp4s.
//
// Two jobs in one script (run once before stage):
//   1. Iterate every recipe in questions.json, render each, and
//      populate the answer cache. After this, all "walkthrough"
//      questions from real callers hit the cache — every call's
//      response time is ~3 seconds. No 90-second renders happening
//      during demo time.
//   2. Copy the resulting mp4s to ~/demo-backups/ with predictable
//      filenames. If the network drops on stage you can play these
//      directly without depending on the AgentPhone → render →
//      ngrok loop working.
//
// Run: node packages/cli/dist/agentphone/prewarm.js
//
// Required env:
//   SHOPIFY_STORE_DOMAIN
//   SHOPIFY_ADMIN_TOKEN     (for parity; not strictly used here)
//   ANTHROPIC_API_KEY       (probe — not strictly needed for prewarm
//                            but fail fast if missing for serve later)
// Optional env:
//   OPENAI_API_KEY          (premium TTS — strongly recommended for
//                            stage-grade voiceovers)
//   DEMOPILOT_QUESTIONS_PATH (override questions.json location)

import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { AnswerCache } from "./cache.js";
import { renderRecipe } from "./runner.js";
import { readFile } from "node:fs/promises";

interface QuestionsConfig {
  store: { name: string };
  recipes: Array<{
    key: string;
    description: string;
    phraseExamples: string[];
    scriptPath: string;
  }>;
}

async function main(): Promise<void> {
  const shopDomain = process.env["SHOPIFY_STORE_DOMAIN"];
  if (!shopDomain) {
    console.error(
      "[prewarm] SHOPIFY_STORE_DOMAIN required (matches the cache key namespace).",
    );
    process.exit(2);
  }
  const questionsPath =
    process.env["DEMOPILOT_QUESTIONS_PATH"] ??
    "demos/pawprint-studio/questions.json";

  const raw = await readFile(resolvePath(questionsPath), "utf8");
  const questions = JSON.parse(raw) as QuestionsConfig;

  const cache = new AnswerCache(
    join(homedir(), ".demopilot", "answer-cache.json"),
  );
  await cache.load();
  console.log(
    `[prewarm] cache loaded with ${cache.size()} existing entries from ` +
      join(homedir(), ".demopilot", "answer-cache.json"),
  );

  const backupDir = join(homedir(), "demo-backups");
  await mkdir(backupDir, { recursive: true });
  console.log(`[prewarm] backup dir: ${backupDir}`);

  // For the public URL: prewarm doesn't have a server running, so
  // we use a placeholder. Real serve invocations later will overwrite
  // the cache with their own public URLs (ngrok). The mp4 files
  // themselves are reusable via the backups regardless.
  const publicBaseUrl =
    process.env["DEMOPILOT_PUBLIC_BASE_URL"] ?? "http://localhost:7321";

  // Defaults — match what `serve` uses for stage renders.
  const renderOpts = {
    format: "tiktok" as const,
    viewport: "800x720",
    voiceProvider: (process.env["OPENAI_API_KEY"] ? "openai" : "say") as
      | "openai"
      | "say",
    voice: process.env["OPENAI_API_KEY"] ? "nova" : "Allison",
  };
  console.log(`[prewarm] render opts: ${JSON.stringify(renderOpts)}`);

  let renderedCount = 0;
  for (const recipe of questions.recipes) {
    const cacheKey = AnswerCache.walkthroughKey(shopDomain, recipe.key);
    console.log(`\n[prewarm] === ${recipe.key} ===`);

    // Always re-render so the cache reflects the LATEST recipe
    // (e.g. you tweaked the JSON). If you want to skip already-cached
    // ones, comment this block.
    console.log(`[prewarm] rendering ${recipe.scriptPath}...`);
    const result = await renderRecipe({
      scriptPath: resolvePath(recipe.scriptPath),
      publicBaseUrl,
      ...renderOpts,
    });
    console.log(
      `[prewarm] rendered in ${(result.renderMs / 1000).toFixed(1)}s → ${result.localPath}`,
    );

    // Populate the cache for serve to find. We store just the
    // filename — the URL is composed at SMS-send time from the
    // server's current publicBaseUrl. This way prewarming at home
    // (localhost URL) still works when serve runs behind ngrok.
    cache.put(cacheKey, {
      videoFilename: result.videoFilename,
      generatedAtMs: Date.now(),
    });

    // Copy to ~/demo-backups/<recipeKey>.mp4 so you can play it
    // directly from disk on stage if the network drops.
    const backupPath = join(backupDir, `${recipe.key}.mp4`);
    await copyFile(result.localPath, backupPath);
    console.log(`[prewarm] backup copy → ${backupPath}`);

    renderedCount++;
  }

  // Final flush to disk.
  await cache.flush();

  console.log(`\n[prewarm] Done. ${renderedCount} recipe(s) cached and backed up.`);
  console.log(`[prewarm] Cache:   ~/.demopilot/answer-cache.json`);
  console.log(`[prewarm] Backups: ${backupDir}/`);
  console.log(
    `\n[prewarm] On stage, every walkthrough call now hits cache → ~3s SMS. ` +
      `If anything breaks, open the mp4s in ${backupDir}/ directly.`,
  );
}

main().catch((err) => {
  console.error(`[prewarm] FAILED: ${(err as Error).message}`);
  process.exit(1);
});

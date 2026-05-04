#!/usr/bin/env node
// Bundle extension entry points with esbuild.
//
// Three entry points become three self-contained ESM bundles:
//   src/background.ts   → dist/background.js
//   src/content.ts      → dist/content.js
//   src/popup/popup.ts  → dist/popup/popup.js
//
// Workspace deps (demopilot-shared) and npm deps (@medv/finder) are inlined.
// Chrome's MV3 module loader takes care of execution from there.

import * as esbuild from "esbuild";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const watch = process.argv.includes("--watch");

// Start clean so cruft from prior tsc runs doesn't ride along.
rmSync(join(root, "dist"), { recursive: true, force: true });

const shared = {
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "chrome120",
  sourcemap: true,
  logLevel: "info",
  // chrome.* APIs are provided by the runtime; mark as external so esbuild
  // doesn't try to inline them.
  external: [],
};

const builds = [
  {
    entryPoints: [join(root, "src/background.ts")],
    outfile: join(root, "dist/background.js"),
    ...shared,
  },
  {
    entryPoints: [join(root, "src/content.ts")],
    outfile: join(root, "dist/content.js"),
    ...shared,
  },
  {
    entryPoints: [join(root, "src/popup/popup.ts")],
    outfile: join(root, "dist/popup/popup.js"),
    ...shared,
  },
];

if (watch) {
  for (const config of builds) {
    const ctx = await esbuild.context(config);
    await ctx.watch();
  }
  console.log("[esbuild] watching for changes…");
} else {
  await Promise.all(builds.map((c) => esbuild.build(c)));
  console.log("[esbuild] bundled 3 entry points");
}

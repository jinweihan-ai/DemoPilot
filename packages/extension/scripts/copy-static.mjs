#!/usr/bin/env node
// Bundle non-TS assets into dist/ so Chrome can load the extension as a flat
// directory (Load Unpacked → packages/extension/dist).
//
// Build pipeline:
//   1. tsc emits dist/{background,content,popup/popup}.js
//   2. this script copies manifest.json + popup.html + popup.css + popup-preview.html

import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const dist = join(root, "dist");

const copies = [
  { from: "manifest.json", to: "manifest.json" },
  { from: "src/popup/popup.html", to: "popup/popup.html" },
  { from: "src/popup/popup.css", to: "popup/popup.css" },
  { from: "src/popup/popup-preview.html", to: "popup/popup-preview.html" },
];

mkdirSync(join(dist, "popup"), { recursive: true });

for (const { from, to } of copies) {
  copyFileSync(join(root, from), join(dist, to));
}

console.log(`[copy-static] copied ${copies.length} files into dist/`);

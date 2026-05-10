#!/usr/bin/env node
// Unlock a password-protected Shopify storefront (dev stores get this
// by default and can't always be disabled from Partner accounts).
//
// One-time setup per DemoPilot profile dir: enters the storefront
// password and saves the resulting session cookie. After this,
// `record` and `run` commands navigate straight to product pages
// — no /password redirect.
//
// Usage (preferred): set env then run.
//   export SHOPIFY_STOREFRONT_PASSWORD='your-password'
//   node packages/cli/dist/shopify/unlock.js
//
// Usage (fallback, less secure — password visible in ps): argv arg.
//   node packages/cli/dist/shopify/unlock.js 'your-password'
//
// Required env: SHOPIFY_STORE_DOMAIN
// Optional env: DEMOPILOT_PROFILE_DIR (default: ~/.demopilot/profile)

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { chromium } from "playwright";

async function main(): Promise<void> {
  const password =
    process.env["SHOPIFY_STOREFRONT_PASSWORD"] ?? process.argv[2];
  if (!password) {
    console.error(
      "[unlock] Usage:\n" +
        "  export SHOPIFY_STOREFRONT_PASSWORD='your-password'\n" +
        "  node packages/cli/dist/shopify/unlock.js\n" +
        "(or pass as argv[2], visible in ps output)",
    );
    process.exit(2);
  }
  const domain = process.env["SHOPIFY_STORE_DOMAIN"];
  if (!domain) {
    console.error(
      "[unlock] SHOPIFY_STORE_DOMAIN env var is required (e.g. 'demopilot-test-store.myshopify.com').",
    );
    process.exit(2);
  }

  const profileDir =
    process.env["DEMOPILOT_PROFILE_DIR"] ??
    join(homedir(), ".demopilot", "profile");
  await mkdir(profileDir, { recursive: true });

  console.log(`[unlock] Profile dir: ${profileDir}`);
  console.log(`[unlock] Opening https://${domain}...`);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    viewport: { width: 1280, height: 720 },
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-default-browser-check",
      "--no-first-run",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`https://${domain}`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    const initialUrl = page.url();
    if (!initialUrl.includes("/password")) {
      console.log(
        `[unlock] No password page detected (landed on ${initialUrl}). Store is already unlocked, or doesn't have password protection.`,
      );
      return;
    }

    console.log(`[unlock] Password page detected. Filling password...`);
    // Shopify's password page renders a single <input type="password">.
    // The submit button has type="submit" but no stable selector across
    // theme versions; we use button[type=submit] which matches both
    // Dawn's button and older themes' input[type=submit].
    await page.fill('input[type="password"]', password);
    await Promise.all([
      page.waitForURL((u) => !u.toString().includes("/password"), {
        timeout: 15000,
      }),
      page.click('button[type="submit"], input[type="submit"]'),
    ]);
    console.log(`[unlock] ✓ Unlocked. Landed on: ${page.url()}`);

    // Sanity-check: navigate to the walnut product page and confirm
    // we're NOT redirected back to /password. Catches "wrong password"
    // cases that somehow let the initial form succeed.
    await page.goto(`https://${domain}/products/walnut-wooden-id-tag`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    if (page.url().includes("/password")) {
      console.error(
        "[unlock] FAILED: redirected back to /password after submit. Wrong password?",
      );
      process.exit(1);
    }
    console.log(
      `[unlock] ✓ Confirmed: walnut product page accessible at ${page.url()}`,
    );
    console.log(
      `[unlock] Session cookies saved to profile dir. Subsequent record/run commands will skip the password page.`,
    );
  } catch (err) {
    console.error(`[unlock] FAILED: ${(err as Error).message}`);
    process.exit(1);
  } finally {
    await context.close();
  }
}

main();

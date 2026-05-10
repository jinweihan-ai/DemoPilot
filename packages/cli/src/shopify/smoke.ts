#!/usr/bin/env node
// Quick connectivity check for the Shopify Admin API.
// Run: node packages/cli/dist/shopify/smoke.js
//
// Reads SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN from env. Verifies
// the token works, then tries to find the "walnut" product (the demo
// hero) and a sample order. Prints what it finds (or what failed).
//
// Designed to be a 5-second canary that you can re-run any time to
// confirm the Shopify wiring still works. Not part of the agent loop.

import { ShopifyAdminClient } from "./admin-client.js";

async function main(): Promise<void> {
  const shopDomain = process.env["SHOPIFY_STORE_DOMAIN"];
  const accessToken = process.env["SHOPIFY_ADMIN_TOKEN"];
  if (!shopDomain || !accessToken) {
    console.error(
      "[smoke] Missing env vars. Set:\n" +
        "  export SHOPIFY_STORE_DOMAIN=your-store.myshopify.com\n" +
        "  export SHOPIFY_ADMIN_TOKEN=shpat_...",
    );
    process.exit(2);
  }

  const client = new ShopifyAdminClient({ shopDomain, accessToken });
  const warnings: string[] = [];

  console.log(`[smoke] Connecting to ${shopDomain}...`);

  // Test 1: find the walnut product.
  console.log(`[smoke] Searching products matching "walnut"...`);
  let product;
  try {
    product = await client.findProduct("walnut");
  } catch (err) {
    console.error(`[smoke] FAILED: ${(err as Error).message}`);
    process.exit(1);
  }

  if (!product) {
    warnings.push(
      `No product matched "walnut". Run the seeder: node packages/cli/dist/shopify/seeder.js`,
    );
    console.warn(
      `[smoke] ⚠ No product matched "walnut". Run the seeder to create it.`,
    );
  } else {
    const inv = await client.inventoryFor(product);
    console.log(`[smoke] ✓ Product: "${product.title}"`);
    console.log(`[smoke]   Handle: ${product.handle}`);
    console.log(
      `[smoke]   Inventory: ${inv.totalQty} units across ${product.variants.length} variant(s)`,
    );
    if (inv.variantBreakdown) {
      for (const v of inv.variantBreakdown) {
        console.log(`[smoke]     - ${v.variantTitle}: ${v.qty}`);
      }
    }
    if (inv.totalQty === 0) {
      warnings.push(
        `"${product.title}" has 0 inventory. Re-run the seeder to set qty.`,
      );
    }
  }

  // Test 2: try to find any order (loose check that order endpoint is accessible).
  console.log(`[smoke] Checking for any test orders...`);
  try {
    const recentParams = new URLSearchParams({ limit: "3", status: "any" });
    const res = await fetch(
      `https://${shopDomain}/admin/api/2024-10/orders.json?${recentParams}`,
      { headers: { "X-Shopify-Access-Token": accessToken } },
    );
    if (!res.ok) {
      const body = await res.text();
      console.error(
        `[smoke] Orders endpoint returned ${res.status}: ${body.slice(0, 200)}`,
      );
      if (res.status === 403) {
        console.error(
          `[smoke] → Missing "read_orders" scope on the custom app. Add it in admin → Apps → Develop apps → Configure Admin API scopes.`,
        );
      }
      process.exit(1);
    }
    const { orders } = (await res.json()) as {
      orders: Array<{ name: string; financial_status: string | null }>;
    };
    if (orders.length === 0) {
      warnings.push(
        `No orders yet. Run the seeder to create one.`,
      );
      console.warn(`[smoke] ⚠ No orders yet. Run the seeder.`);
    } else {
      console.log(`[smoke] ✓ Found ${orders.length} order(s):`);
      for (const o of orders) {
        console.log(`[smoke]     ${o.name} (financial: ${o.financial_status ?? "—"})`);
      }
    }
  } catch (err) {
    console.error(`[smoke] Orders probe failed: ${(err as Error).message}`);
    process.exit(1);
  }

  if (warnings.length > 0) {
    console.error(`\n[smoke] Setup incomplete (${warnings.length} issue(s)):`);
    for (const w of warnings) console.error(`  - ${w}`);
    console.error(
      `\n[smoke] Auth is working, but the store has no test data yet. Run:\n` +
        `  node packages/cli/dist/shopify/seeder.js\n` +
        `to create products + order + inventory in one shot.`,
    );
    process.exit(1);
  }

  console.log(`\n[smoke] All checks passed. Shopify wiring is ready.`);
}

main().catch((err) => {
  console.error(`[smoke] Unexpected error: ${(err as Error).message}`);
  process.exit(1);
});

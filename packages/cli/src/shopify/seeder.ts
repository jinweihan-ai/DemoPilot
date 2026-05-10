#!/usr/bin/env node
// Seed the demo dev store with the products + order needed for the
// May 17 hackathon demo. Idempotent: re-running won't duplicate.
//
// Creates:
//   1. "Walnut Wooden ID Tag" — 2 variants (Standard 1.5", Large 2"),
//      28 total inventory. This is the hero product Q3 records on.
//   2. "Custom Pet Portrait T-Shirt" — 1 variant, 14 inventory.
//      Filler product so the store feels real.
//   3. "Engraved Stainless Pet Bowl" — 1 variant, 22 inventory.
//   4. One mock customer "Alex Demo".
//   5. One paid + fulfilled order for that customer containing 1
//      Walnut Wooden ID Tag. This is what Q2 looks up.
//
// REQUIRED SCOPES on the custom app (in addition to the read_* ones):
//   - write_products
//   - write_inventory
//   - write_orders
//   - write_customers
//
// If you get 403s, that's the missing scope. Update the app's
// scopes in admin → Apps → Develop apps → Configure Admin API scopes,
// then re-install. The shpat_ token stays the same.

import {
  type ShopifyOrder,
  type ShopifyProduct,
  type ShopifyVariant,
} from "./types.js";

const API_VERSION = "2024-10";

interface Config {
  shopDomain: string;
  accessToken: string;
}

class Seeder {
  private readonly base: string;
  private readonly headers: Record<string, string>;

  constructor(cfg: Config) {
    this.base = `https://${cfg.shopDomain}/admin/api/${API_VERSION}`;
    this.headers = {
      "X-Shopify-Access-Token": cfg.accessToken,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
  }

  async run(): Promise<void> {
    console.log(`[seed] Seeding ${this.base.replace(/^https:\/\//, "")}`);

    const locationId = await this.getPrimaryLocationId();
    console.log(`[seed] Using primary location_id: ${locationId}`);

    // Idempotent: skip products that already exist by handle.
    const existing = await this.listProducts();
    const existingHandles = new Set(existing.map((p) => p.handle));

    const walnut = await this.ensureProduct({
      title: "Walnut Wooden ID Tag",
      handle: "walnut-wooden-id-tag",
      body_html:
        "<p>Hand-engraved walnut pet ID tag. Add your pet's name and your phone number — engraving included.</p>",
      vendor: "Pawprint Studio",
      product_type: "ID Tags",
      variants: [
        { title: 'Standard (1.5")', option1: 'Standard (1.5")', price: "24.00", inventory_management: "shopify", inventory_policy: "continue" },
        { title: 'Large (2")',     option1: 'Large (2")',     price: "28.00", inventory_management: "shopify", inventory_policy: "continue" },
      ],
      options: [{ name: "Size", values: ['Standard (1.5")', 'Large (2")'] }],
      images: [{ src: "https://images.unsplash.com/photo-1583511666407-5f06533f2113?w=800" }],
      existingHandles,
    });

    const tshirt = await this.ensureProduct({
      title: "Custom Pet Portrait T-Shirt",
      handle: "custom-pet-portrait-tshirt",
      body_html:
        "<p>Soft cotton tee printed with a custom portrait of your pet. Upload any photo.</p>",
      vendor: "Pawprint Studio",
      product_type: "Apparel",
      variants: [
        { title: "Default", option1: "Default", price: "35.00", inventory_management: "shopify", inventory_policy: "continue" },
      ],
      options: [{ name: "Title", values: ["Default"] }],
      images: [{ src: "https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?w=800" }],
      existingHandles,
    });

    const bowl = await this.ensureProduct({
      title: "Engraved Stainless Pet Bowl",
      handle: "engraved-stainless-pet-bowl",
      body_html:
        "<p>18/8 stainless steel bowl with your pet's name laser-engraved on the rim.</p>",
      vendor: "Pawprint Studio",
      product_type: "Bowls",
      variants: [
        { title: "Default", option1: "Default", price: "19.00", inventory_management: "shopify", inventory_policy: "continue" },
      ],
      options: [{ name: "Title", values: ["Default"] }],
      images: [{ src: "https://images.unsplash.com/photo-1601758228041-f3b2795255f1?w=800" }],
      existingHandles,
    });

    // Inventory setup is two-step:
    //   1. Mark each inventory_item as tracked (PUT /inventory_items/{id}).
    //      When products are created via REST, variants default to
    //      inventory_management=null, and inventory_levels/set returns
    //      422 "Inventory item does not have inventory tracking enabled".
    //      The `inventory_management: "shopify"` field above handles
    //      this for FRESH creates, but products that already exist from
    //      a prior seeder run had their items created untracked — we
    //      have to explicitly enable tracking on those.
    //   2. THEN set inventory_levels with the desired qty.
    // Both calls are idempotent.
    const invMap: Array<{ variant: ShopifyVariant; qty: number }> = [
      { variant: walnut.variants[0]!, qty: 18 },
      { variant: walnut.variants[1]!, qty: 10 },
      { variant: tshirt.variants[0]!, qty: 14 },
      { variant: bowl.variants[0]!, qty: 22 },
    ];
    for (const { variant, qty } of invMap) {
      // Three updates per variant — all idempotent:
      //   1. Set inventory_policy=continue (button stays enabled
      //      even if storefront cache thinks inventory is low)
      //   2. Enable tracking (required before set-inventory works)
      //   3. Set the actual inventory quantity
      await this.setVariantPolicy(variant.id, "continue");
      await this.enableTracking(variant.inventory_item_id);
      await this.setInventory(variant.inventory_item_id, locationId, qty);
      console.log(
        `[seed] ✓ Inventory: variant ${variant.id} (${variant.title}) → ${qty}, policy=continue`,
      );
    }

    // Customer + order.
    const customer = await this.ensureCustomer({
      first_name: "Alex",
      last_name: "Demo",
      email: "alex@example.com",
      phone: null,
    });

    // Check if an order for this customer already exists (idempotency).
    const existingOrders = await this.listOrdersForCustomer(customer.id);
    let order: ShopifyOrder;
    if (existingOrders.length > 0) {
      order = existingOrders[0]!;
      console.log(`[seed] ✓ Order ${order.name} (already exists)`);
    } else {
      order = await this.createOrder({
        customerId: customer.id,
        variantId: walnut.variants[0]!.id,
        unitPrice: "24.00",
      });
      console.log(`[seed] ✓ Order ${order.name} created (paid + fulfilled)`);
    }

    console.log(`[seed] Done. Demo order name to reference in Q2: ${order.name}`);
    console.log(
      `[seed] Update demos/pawprint-studio/questions.json's expectedSMS to use ${order.name} if it isn't #1024.`,
    );
  }

  // ── Helpers ─────────────────────────────────────────────────────

  private async getPrimaryLocationId(): Promise<number> {
    const data = await this.get<{ locations: Array<{ id: number; primary: boolean }> }>(
      "locations.json",
    );
    const primary = data.locations.find((l) => l.primary) ?? data.locations[0];
    if (!primary) throw new Error("No locations on this store.");
    return primary.id;
  }

  private async listProducts(): Promise<ShopifyProduct[]> {
    const data = await this.get<{ products: ShopifyProduct[] }>(
      "products.json?limit=100&fields=id,title,handle,variants",
    );
    return data.products;
  }

  private async ensureProduct(p: {
    title: string;
    handle: string;
    body_html: string;
    vendor: string;
    product_type: string;
    variants: Array<{
      title: string;
      option1: string;
      price: string;
      /** "shopify" enables Shopify-managed inventory tracking from
       *  creation. Without this, inventory_levels/set will 422 until
       *  we PUT /inventory_items/{id} with tracked: true. */
      inventory_management?: "shopify" | null;
      /** "continue" = sell when out of stock (default "deny" disables
       *  the Add to Cart button on the storefront when stock looks
       *  empty — which can trigger from cache lag even when stock is
       *  actually set. "continue" makes the demo robust to that. */
      inventory_policy?: "deny" | "continue";
    }>;
    options: Array<{ name: string; values: string[] }>;
    images: Array<{ src: string }>;
    existingHandles: Set<string>;
  }): Promise<ShopifyProduct> {
    if (p.existingHandles.has(p.handle)) {
      const data = await this.get<{ products: ShopifyProduct[] }>(
        `products.json?handle=${encodeURIComponent(p.handle)}&fields=id,title,handle,status,variants`,
      );
      const found = data.products[0];
      if (found) {
        console.log(`[seed] ✓ Product "${p.title}" (already exists, handle=${p.handle})`);
        return found;
      }
    }
    const body = {
      product: {
        title: p.title,
        handle: p.handle,
        body_html: p.body_html,
        vendor: p.vendor,
        product_type: p.product_type,
        status: "active",
        options: p.options,
        variants: p.variants,
        images: p.images,
      },
    };
    const created = await this.post<{ product: ShopifyProduct }>(
      "products.json",
      body,
    );
    console.log(`[seed] ✓ Product "${p.title}" (handle=${p.handle}, id=${created.product.id})`);
    return created.product;
  }

  private async setInventory(
    inventoryItemId: number,
    locationId: number,
    available: number,
  ): Promise<void> {
    await this.post("inventory_levels/set.json", {
      location_id: locationId,
      inventory_item_id: inventoryItemId,
      available,
    });
  }

  /** Enable shopify-managed inventory tracking on an inventory_item.
   *  Idempotent — safe to call even if already tracked. Required before
   *  inventory_levels/set will accept a qty. */
  private async enableTracking(inventoryItemId: number): Promise<void> {
    await this.put(`inventory_items/${inventoryItemId}.json`, {
      inventory_item: {
        id: inventoryItemId,
        tracked: true,
      },
    });
  }

  /** Set inventory_policy on an existing variant. "continue" means
   *  "sell when out of stock" — the storefront keeps the Add-to-Cart
   *  button enabled regardless of inventory state. The default "deny"
   *  disables the button when inventory looks zero, which can fire
   *  spuriously due to storefront-cache lag right after a fresh
   *  inventory_levels/set. For demo data, "continue" is correct. */
  private async setVariantPolicy(
    variantId: number,
    policy: "deny" | "continue",
  ): Promise<void> {
    await this.put(`variants/${variantId}.json`, {
      variant: {
        id: variantId,
        inventory_policy: policy,
      },
    });
  }

  private async ensureCustomer(c: {
    first_name: string;
    last_name: string;
    email: string;
    phone: string | null;
  }): Promise<{ id: number; email: string }> {
    const params = new URLSearchParams({ query: `email:${c.email}` });
    const search = await this.get<{ customers: Array<{ id: number; email: string }> }>(
      `customers/search.json?${params}`,
    );
    if (search.customers.length > 0) {
      console.log(`[seed] ✓ Customer ${c.email} (already exists)`);
      return search.customers[0]!;
    }
    const created = await this.post<{ customer: { id: number; email: string } }>(
      "customers.json",
      { customer: c },
    );
    console.log(`[seed] ✓ Customer ${c.email} created`);
    return created.customer;
  }

  private async listOrdersForCustomer(customerId: number): Promise<ShopifyOrder[]> {
    const params = new URLSearchParams({
      customer_id: String(customerId),
      status: "any",
      limit: "5",
    });
    const data = await this.get<{ orders: ShopifyOrder[] }>(`orders.json?${params}`);
    return data.orders;
  }

  private async createOrder(o: {
    customerId: number;
    variantId: number;
    unitPrice: string;
  }): Promise<ShopifyOrder> {
    // inventory_behaviour: "bypass" — don't try to decrement stock.
    // For seed data we want the 18 units we just set to STAY at 18.
    // Also dodges a known race where "Unable to claim inventory"
    // returns 422 when inventory was set seconds earlier in the
    // same script (Shopify's inventory index needs a moment).
    const body = {
      order: {
        customer: { id: o.customerId },
        line_items: [
          {
            variant_id: o.variantId,
            quantity: 1,
            price: o.unitPrice,
          },
        ],
        financial_status: "paid",
        fulfillment_status: "fulfilled",
        inventory_behaviour: "bypass",
        send_receipt: false,
        send_fulfillment_receipt: false,
      },
    };
    const created = await this.post<{ order: ShopifyOrder }>("orders.json", body);
    return created.order;
  }

  // ── HTTP ────────────────────────────────────────────────────────

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.base}/${path}`, { headers: this.headers });
    if (!res.ok) throw await this.errFrom(res, "GET", path);
    return (await res.json()) as T;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.base}/${path}`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await this.errFrom(res, "POST", path);
    return (await res.json()) as T;
  }

  private async put<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.base}/${path}`, {
      method: "PUT",
      headers: this.headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await this.errFrom(res, "PUT", path);
    return (await res.json()) as T;
  }

  private async errFrom(res: Response, method: string, path: string): Promise<Error> {
    const txt = await res.text().catch(() => "");
    const msg = `Shopify ${res.status} on ${method} ${path}: ${txt.slice(0, 300)}`;
    if (res.status === 403) {
      return new Error(
        msg +
          "\n  → Missing scope. Update the custom app's Admin API scopes to include " +
          "write_products + write_inventory + write_orders + write_customers, " +
          "then reinstall the app (token stays the same).",
      );
    }
    return new Error(msg);
  }
}

async function main(): Promise<void> {
  const shopDomain = process.env["SHOPIFY_STORE_DOMAIN"];
  const accessToken = process.env["SHOPIFY_ADMIN_TOKEN"];
  if (!shopDomain || !accessToken) {
    console.error(
      "[seed] Missing env vars. Set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_TOKEN.",
    );
    process.exit(2);
  }
  const seeder = new Seeder({ shopDomain, accessToken });
  await seeder.run();
}

main().catch((err) => {
  console.error(`[seed] FAILED: ${(err as Error).message}`);
  process.exit(1);
});

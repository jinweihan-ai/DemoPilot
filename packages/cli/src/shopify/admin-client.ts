// Shopify Admin API client — minimum surface for customer-service agent.
//
// Uses REST Admin API (simpler than GraphQL for our 3 use cases:
// inventory lookup, order lookup, store metadata). All requests are
// authenticated with the X-Shopify-Access-Token header.
//
// The token comes from a "Custom app" inside the merchant's dev store
// (Settings → Apps → Develop apps), NOT from an OAuth flow. For
// hackathon scope this is dramatically simpler. Production would
// install our app on the merchant's store via OAuth and store the
// resulting access token per-shop.

import {
  type InventoryAnswer,
  type OrderAnswer,
  type ShopifyOrder,
  type ShopifyProduct,
} from "./types.js";

const API_VERSION = "2024-10";

export interface ShopifyAdminClientConfig {
  /** Shop domain like "pawprint-studio-dev.myshopify.com" — without protocol. */
  shopDomain: string;
  /** Admin API access token (shpat_...) from a Custom app install. */
  accessToken: string;
  /** Optional override (used in tests). Defaults to fetch. */
  fetchImpl?: typeof fetch;
}

export class ShopifyAdminClient {
  private readonly base: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ShopifyAdminClientConfig) {
    this.base = `https://${config.shopDomain}/admin/api/${API_VERSION}`;
    this.headers = {
      "X-Shopify-Access-Token": config.accessToken,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  /** Convenience: find a product whose handle, title, or any variant
   *  matches the query (case-insensitive substring). Used when the
   *  caller phones in and says "the walnut ID tag" — we don't have
   *  the exact handle. */
  async findProduct(query: string): Promise<ShopifyProduct | null> {
    const lowered = query.toLowerCase().trim();
    // REST products endpoint with title param does prefix match; we'll
    // fall back to listing + client-side filter for handle / variant
    // title matches. For 200-product stores this is fine.
    const params = new URLSearchParams({
      limit: "100",
      fields: "id,title,handle,status,variants",
    });
    const data = await this.get<{ products: ShopifyProduct[] }>(
      `products.json?${params}`,
    );
    const matches = data.products.filter((p) => {
      if (p.status !== "active") return false;
      if (p.title.toLowerCase().includes(lowered)) return true;
      if (p.handle.toLowerCase().includes(lowered)) return true;
      return p.variants.some((v) => v.title.toLowerCase().includes(lowered));
    });
    return matches[0] ?? null;
  }

  /** Sum of inventory across all variants of a product. */
  async inventoryFor(product: ShopifyProduct): Promise<InventoryAnswer> {
    const totalQty = product.variants.reduce(
      (sum, v) => sum + (v.inventory_quantity ?? 0),
      0,
    );
    const variantBreakdown =
      product.variants.length > 1
        ? product.variants.map((v) => ({
            variantTitle: v.title,
            qty: v.inventory_quantity ?? 0,
          }))
        : undefined;
    return {
      productTitle: product.title,
      inStock: totalQty > 0,
      totalQty,
      ...(variantBreakdown !== undefined && { variantBreakdown }),
    };
  }

  /** Find an order by its display name (e.g. "#1024" or "1024"). */
  async findOrderByName(name: string): Promise<ShopifyOrder | null> {
    // Normalize: customer might say "ten twenty four" or "1024" — caller
    // is responsible for translating that to digits. We accept both
    // "1024" and "#1024".
    const normalized = name.startsWith("#") ? name : `#${name}`;
    const params = new URLSearchParams({
      name: normalized,
      status: "any", // include cancelled/closed
      limit: "1",
    });
    const data = await this.get<{ orders: ShopifyOrder[] }>(
      `orders.json?${params}`,
    );
    return data.orders[0] ?? null;
  }

  /** Translate an Order's raw status fields + your store's return
   *  policy into a one-paragraph answer the agent can text back. */
  async returnAnswerFor(
    order: ShopifyOrder,
    returnWindowDays = 30,
  ): Promise<OrderAnswer> {
    const created = new Date(order.created_at);
    const daysSince = Math.floor(
      (Date.now() - created.getTime()) / (1000 * 60 * 60 * 24),
    );

    let status: OrderAnswer["status"];
    if (order.financial_status === "refunded") status = "refunded";
    else if (order.financial_status === "pending" || order.financial_status === null)
      status = "unpaid";
    else if (order.fulfillment_status === "fulfilled") {
      // Best-effort: if it was fulfilled more than 3 days ago, call it delivered.
      status = daysSince > 3 ? "delivered" : "shipped";
    } else if (order.fulfillment_status === null) status = "processing";
    else status = "unknown";

    const eligibleForReturn =
      status !== "unpaid" &&
      status !== "refunded" &&
      daysSince <= returnWindowDays;

    const returnPolicySummary = eligibleForReturn
      ? `Yes — order ${order.name} qualifies for return (within ${returnWindowDays}-day window). We'll text you a prepaid label shortly. Refund 5-7 business days after we receive it.`
      : status === "refunded"
        ? `Order ${order.name} has already been refunded.`
        : status === "unpaid"
          ? `Order ${order.name} hasn't been paid yet — no return needed.`
          : `Order ${order.name} is past our ${returnWindowDays}-day return window (${daysSince} days since order). Contact us at hello@pawprint-studio.com for an exception review.`;

    return {
      orderName: order.name,
      status,
      ...(status === "shipped" || status === "delivered"
        ? { shippedDaysAgo: daysSince }
        : {}),
      eligibleForReturn,
      returnPolicySummary,
    };
  }

  /** Low-level GET. Surfaces Shopify error bodies in thrown messages. */
  private async get<T>(path: string): Promise<T> {
    const url = `${this.base}/${path}`;
    const res = await this.fetchImpl(url, { headers: this.headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Shopify ${res.status} on GET ${path}: ${body.slice(0, 300)}`,
      );
    }
    return (await res.json()) as T;
  }
}

// Dispatcher — given a classified question + the caller's phone, produce
// the immediate spoken response AND kick off any async work (SMS, video
// rendering) that needs to happen after the call hangs up.
//
// Three response shapes:
//   • "say + sms now"     (inventory, order_status): immediate Shopify
//                          lookup, agent acknowledges + texts immediately.
//   • "say + sms later"   (walkthrough): agent acknowledges, video is
//                          rendered async, SMS sent when done.
//   • "say + done"        (unrecognized): agent asks customer to follow
//                          up via email.

import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

import { ShopifyAdminClient } from "../shopify/admin-client.js";
import { AnswerCache } from "./cache.js";
import { classifyQuestion, type WalkthroughRecipe } from "./classifier.js";
import { renderRecipe } from "./runner.js";
import { sendSMS } from "./sms.js";

export interface DispatcherConfig {
  /** Shopify connection (the merchant's store). */
  shopify: ShopifyAdminClient;
  /** Public base URL of THIS server (for building video links). */
  publicBaseUrl: string;
  /** Path to questions.json that lists walkthrough recipes. */
  questionsJsonPath: string;
  /** Store domain — used as a namespace in the answer cache so
   *  multi-store deployments don't collide. */
  storeDomain: string;
  /** Pre-loaded answer cache. The dispatcher checks it on every
   *  walkthrough question; if hit, it skips the render and SMSes the
   *  cached video URL within ~1s. This is the stage moment. */
  cache: AnswerCache;
  /** Optional override of render settings. Defaults are sensible. */
  renderDefaults?: {
    format?: "youtube" | "tiktok";
    viewport?: string;
    voiceProvider?: "say" | "openai";
    voice?: string;
    musicPath?: string;
  };
}

export interface DispatchResult {
  /** What the voice agent should say to the caller before hanging up. */
  say: string;
  /** Whether to end the call immediately (true for all our paths). */
  endCall: boolean;
}

interface QuestionsConfig {
  store: { name: string; returnWindowDays?: number };
  recipes: Array<{
    key: string;
    description: string;
    phraseExamples: string[];
    scriptPath: string;
  }>;
}

export class Dispatcher {
  constructor(private readonly cfg: DispatcherConfig) {}

  async handleCall(transcript: string, callerPhone: string): Promise<DispatchResult> {
    const questions = await this.loadQuestions();
    const recipes: WalkthroughRecipe[] = questions.recipes.map((r) => ({
      key: r.key,
      description: r.description,
      phraseExamples: r.phraseExamples,
    }));

    let classified;
    try {
      classified = await classifyQuestion({ transcript, recipes });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[dispatcher] classifier failed:`, err);
      return {
        say: "I'm having trouble understanding that question. Could you try our website or send an email to hello@pawprint-studio.com?",
        endCall: true,
      };
    }

    // eslint-disable-next-line no-console
    console.log(
      `[dispatcher] classified: type=${classified.type} ` +
        `${classified.recipeKey ? `recipe=${classified.recipeKey}` : ""}` +
        `${classified.productQuery ? `product="${classified.productQuery}"` : ""}` +
        `${classified.orderNumber ? `order=${classified.orderNumber}` : ""} ` +
        `(${classified.reasoning})`,
    );

    switch (classified.type) {
      case "inventory":
        return this.handleInventory(classified.productQuery ?? "", callerPhone);
      case "order_status":
        return this.handleOrderStatus(classified.orderNumber ?? "", callerPhone);
      case "walkthrough":
        return this.handleWalkthrough(
          classified.recipeKey ?? "",
          questions,
          callerPhone,
        );
    }
  }

  // ── Inventory ───────────────────────────────────────────────────

  private async handleInventory(query: string, to: string): Promise<DispatchResult> {
    if (!query) {
      return {
        say: "I didn't catch which product you're asking about. Could you try again?",
        endCall: true,
      };
    }
    const product = await this.cfg.shopify.findProduct(query);
    if (!product) {
      const body = `We couldn't find a product matching "${query}". Browse all products at our store page.`;
      void this.fireSms(to, body);
      return {
        say: `I couldn't find a product matching "${query}". I'll text you the store link.`,
        endCall: true,
      };
    }
    const inv = await this.cfg.shopify.inventoryFor(product);
    const body = this.formatInventoryAnswer(inv, product.handle);
    void this.fireSms(to, body);
    return {
      say: inv.inStock
        ? `Yes, ${product.title} is in stock. Texting you the details now.`
        : `${product.title} is out of stock right now. Texting you details.`,
      endCall: true,
    };
  }

  private formatInventoryAnswer(
    inv: Awaited<ReturnType<ShopifyAdminClient["inventoryFor"]>>,
    handle: string,
  ): string {
    const stockLine = inv.inStock
      ? `Yes — ${inv.productTitle}, ${inv.totalQty} in stock.`
      : `${inv.productTitle} is currently out of stock.`;
    const variantLines = inv.variantBreakdown
      ? "\n" +
        inv.variantBreakdown
          .map((v) => `  • ${v.variantTitle}: ${v.qty} units`)
          .join("\n")
      : "";
    const link = `https://${this.cfg.shopify["base"]?.split("/")?.[2] ?? ""}/products/${handle}`;
    return `${stockLine}${variantLines}\n\nShop it: ${link}`;
  }

  // ── Order status / return ───────────────────────────────────────

  private async handleOrderStatus(
    orderNumber: string,
    to: string,
  ): Promise<DispatchResult> {
    if (!orderNumber) {
      return {
        say: "I didn't catch the order number. Please include the number like 'order ten oh one'.",
        endCall: true,
      };
    }
    const order = await this.cfg.shopify.findOrderByName(orderNumber);
    if (!order) {
      const body = `We couldn't find order #${orderNumber}. Check the order number in your confirmation email, or reach us at hello@pawprint-studio.com.`;
      void this.fireSms(to, body);
      return {
        say: `I couldn't find order ${orderNumber} in our system. I'll text you our support email.`,
        endCall: true,
      };
    }
    const answer = await this.cfg.shopify.returnAnswerFor(order);
    void this.fireSms(to, answer.returnPolicySummary);
    return {
      say: answer.eligibleForReturn
        ? `Yes, order ${order.name} qualifies for return. Texting you the prepaid label and refund timing now.`
        : `Texting you details on order ${order.name} now.`,
      endCall: true,
    };
  }

  // ── Walkthrough (video) ─────────────────────────────────────────

  private async handleWalkthrough(
    recipeKey: string,
    questions: QuestionsConfig,
    to: string,
  ): Promise<DispatchResult> {
    const recipe = questions.recipes.find((r) => r.key === recipeKey);
    if (!recipe) {
      return {
        say: "I don't have a walkthrough for that yet. I'll have someone follow up by email.",
        endCall: true,
      };
    }

    // CACHE CHECK: have we rendered this exact (store, recipe) before?
    // This is the stage moment — same question second time = SMS in ~1s
    // instead of 30-90s.
    const cacheKey = AnswerCache.walkthroughKey(
      this.cfg.storeDomain,
      recipe.key,
    );
    const cached = this.cfg.cache.hit(cacheKey);
    if (cached?.videoFilename) {
      // URL is composed FRESH each hit using the current publicBaseUrl
      // so the cache survives ngrok URL changes / server restarts.
      const videoUrl = this.composeVideoUrl(cached.videoFilename);
      const smsBody = `Here's the walkthrough you asked for: ${videoUrl}`;
      // eslint-disable-next-line no-console
      console.log(
        `[dispatcher] cache HIT (${cacheKey}, hits=${cached.hitCount}): ${videoUrl}`,
      );
      void this.fireSms(to, smsBody);
      return {
        // Note the wording difference. First time: "in about a minute."
        // Second time: "Sending now." — that's the pitch beat.
        say: "Sending the walkthrough now.",
        endCall: true,
      };
    }

    // CACHE MISS: render now, cache when done.
    // eslint-disable-next-line no-console
    console.log(`[dispatcher] cache MISS (${cacheKey}); rendering fresh.`);
    void this.fireWalkthrough(recipe.scriptPath, to, cacheKey);
    return {
      say: "Got it. I'll text you a short video walkthrough in about a minute.",
      endCall: true,
    };
  }

  private async fireWalkthrough(
    scriptPath: string,
    to: string,
    cacheKey: string,
  ): Promise<void> {
    try {
      // eslint-disable-next-line no-console
      console.log(`[dispatcher] rendering ${scriptPath} for ${to}...`);
      const r = this.cfg.renderDefaults ?? {};
      const result = await renderRecipe({
        scriptPath: resolvePath(scriptPath),
        publicBaseUrl: this.cfg.publicBaseUrl,
        ...(r.format && { format: r.format }),
        ...(r.viewport && { viewport: r.viewport }),
        ...(r.voiceProvider && { voiceProvider: r.voiceProvider }),
        ...(r.voice && { voice: r.voice }),
        ...(r.musicPath && { musicPath: r.musicPath }),
      });
      // eslint-disable-next-line no-console
      console.log(
        `[dispatcher] rendered in ${(result.renderMs / 1000).toFixed(1)}s: ${result.videoUrl}`,
      );
      const smsBody = `Here's the walkthrough you asked for: ${result.videoUrl}`;
      await sendSMS({ to, body: smsBody });

      // Cache by FILENAME only — URL gets recomposed at hit time
      // from the server's current publicBaseUrl. This way a cache
      // prewarmed under localhost still works when serve is later
      // running behind ngrok.
      this.cfg.cache.put(cacheKey, {
        videoFilename: result.videoFilename,
        generatedAtMs: Date.now(),
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[dispatcher] walkthrough render failed:`, err);
      await sendSMS({
        to,
        body: "Sorry — our system hit an error generating your walkthrough. Please reach hello@pawprint-studio.com and a real human will help.",
      }).catch(() => {});
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────

  /** Build the public URL for a video filename using the server's
   *  CURRENT publicBaseUrl. Re-computed on every cache hit so URL
   *  changes (e.g. new ngrok subdomain) propagate without needing
   *  cache invalidation. */
  private composeVideoUrl(filename: string): string {
    return `${this.cfg.publicBaseUrl.replace(/\/$/, "")}/videos/${filename}`;
  }

  private async fireSms(to: string, body: string): Promise<void> {
    try {
      await sendSMS({ to, body });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[dispatcher] SMS failed:`, err);
    }
  }

  private async loadQuestions(): Promise<QuestionsConfig> {
    const raw = await readFile(this.cfg.questionsJsonPath, "utf8");
    return JSON.parse(raw) as QuestionsConfig;
  }
}

// Playwright (Chromium) driver. Handles all web-SaaS demo recording.
// This is the implementation that's been driving DemoPilot since Day 1;
// the only difference is everything's now behind the UIDriver interface
// so iOS/Android drivers can slot into the same orchestrator.

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Action } from "demopilot-shared";
import { DemoPilotError, Errors } from "demopilot-shared";
import {
  chromium,
  type BrowserContext,
  type Page,
} from "playwright";

import { createCinematographer, type Cinematographer } from "../cinematographer.js";
import type {
  ActionTimingRecord,
  DownloadInfo,
  DriverCapabilities,
  DriverCloseResult,
  DriverLaunchOptions,
  UIDriver,
} from "./types.js";

export class PlaywrightDriver implements UIDriver {
  readonly capabilities: DriverCapabilities = {
    supportsRuntimeOverlay: true,
    hasUrlAddressing: true,
    supportsSourceSearch: true,
  };

  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private cinematographer: Cinematographer | null = null;
  private downloads: DownloadInfo[] = [];
  private downloadHandlers: Array<(info: DownloadInfo) => void> = [];
  private videoDir: string | null = null;
  private downloadDir: string | null = null;

  async launch(opts: DriverLaunchOptions): Promise<void> {
    if (this.context) {
      throw new Error("PlaywrightDriver.launch called twice on same instance");
    }
    await mkdir(opts.profileDir, { recursive: true });
    this.downloadDir = opts.downloadDir;
    if (this.downloadDir) {
      await mkdir(this.downloadDir, { recursive: true });
    }

    // recordVideo is opt-in. Record-pass passes no videoDir; run-pass passes one.
    if (opts.recordVideoDir) {
      await mkdir(opts.recordVideoDir, { recursive: true });
      this.videoDir = opts.recordVideoDir;
    }

    this.context = await chromium.launchPersistentContext(opts.profileDir, {
      headless: opts.headless,
      viewport: opts.viewport,
      ...(this.videoDir && {
        recordVideo: { dir: this.videoDir, size: opts.viewport },
      }),
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-default-browser-check",
        "--no-first-run",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
    });

    // Stealth: hide navigator.webdriver from page-side detection.
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });

    // Cinematography is opt-in too. Only run-pass needs it.
    if (opts.cinematography) {
      this.cinematographer = createCinematographer();
      await this.cinematographer.install(this.context);
    }

    // Wire downloads to whatever handler is registered. Downloads fire
    // on Page, not Context, so we have to attach per-page.
    const wireDownloads = (p: Page): void => {
      p.on("download", async (download) => {
        if (!this.downloadDir) return;
        try {
          const filename = download.suggestedFilename();
          const savedTo = join(this.downloadDir, filename);
          await download.saveAs(savedTo);
          const info: DownloadInfo = { filename, savedTo };
          this.downloads.push(info);
          for (const h of this.downloadHandlers) h(info);
          // Bonus on web: flash the cinematographer's faux download bar.
          if (this.cinematographer) {
            this.cinematographer.showDownload(p, filename).catch(() => {});
          }
        } catch {
          // Best-effort.
        }
      });
    };
    if (this.downloadDir) {
      this.context.on("page", wireDownloads);
      for (const p of this.context.pages()) wireDownloads(p);
    }

    if (process.env["DEMOPILOT_DEBUG"] === "1") {
      const wirePage = (p: Page): void => {
        // eslint-disable-next-line no-console
        p.on("console", (msg) => console.log("[page]", msg.type(), msg.text()));
        // eslint-disable-next-line no-console
        p.on("pageerror", (err) => console.error("[page error]", err.message));
      };
      this.context.on("page", wirePage);
      for (const p of this.context.pages()) wirePage(p);
    }

    this.page = this.context.pages()[0] ?? (await this.context.newPage());
  }

  async screenshot(): Promise<Buffer> {
    if (!this.page) throw new Error("PlaywrightDriver: not launched");
    return this.page.screenshot({ type: "png", fullPage: false });
  }

  async accessibilityDigest(): Promise<string> {
    if (!this.page) throw new Error("PlaywrightDriver: not launched");
    return captureAccessibilityDigest(this.page);
  }

  currentLocation(): string {
    if (!this.page) throw new Error("PlaywrightDriver: not launched");
    return this.page.url();
  }

  async performRaw(action: Action): Promise<void> {
    if (!this.page) throw new Error("PlaywrightDriver: not launched");
    await performActionRaw(this.page, action);
  }

  async performWithCinematography(action: Action): Promise<ActionTimingRecord> {
    if (!this.page) throw new Error("PlaywrightDriver: not launched");
    if (!this.cinematographer) {
      throw new Error(
        "PlaywrightDriver.performWithCinematography called but cinematography wasn't enabled at launch",
      );
    }
    const t = await this.cinematographer.perform(this.page, action);
    return {
      action: t.action,
      startMs: t.startMs,
      endMs: t.endMs,
      success: t.success,
    };
  }

  getTimeline(): ReadonlyArray<ActionTimingRecord> {
    if (!this.cinematographer) return [];
    return this.cinematographer.getTimeline().map((t) => ({
      action: t.action,
      startMs: t.startMs,
      endMs: t.endMs,
      success: t.success,
    }));
  }

  onDownload(handler: (info: DownloadInfo) => void): void {
    this.downloadHandlers.push(handler);
  }

  async close(): Promise<DriverCloseResult> {
    let videoPath: string | undefined;
    try {
      if (this.context) {
        // Closing the context flushes the recordVideo to disk.
        await this.context.close();
      }
    } finally {
      this.context = null;
      this.page = null;
    }
    if (this.videoDir) {
      const { readdir } = await import("node:fs/promises");
      try {
        const files = await readdir(this.videoDir);
        const webm = files.find((f) => f.endsWith(".webm"));
        if (webm) videoPath = join(this.videoDir, webm);
      } catch {
        // best-effort
      }
    }
    return {
      ...(videoPath !== undefined && { videoPath }),
      downloads: this.downloads,
    };
  }
}

// ── Action execution (was performActionRaw in orchestrator.ts) ──────────

async function performActionRaw(page: Page, action: Action): Promise<void> {
  try {
    switch (action.action) {
      case "click":
        await page.locator(action.selector).first().click({ timeout: 5000 });
        break;
      case "type":
        await page
          .locator(action.selector)
          .first()
          .fill(action.value, { timeout: 5000 });
        break;
      case "scroll":
        await page.mouse.wheel(
          action.direction === "right"
            ? action.amount
            : action.direction === "left"
              ? -action.amount
              : 0,
          action.direction === "down"
            ? action.amount
            : action.direction === "up"
              ? -action.amount
              : 0,
        );
        break;
      case "hover":
        await page.locator(action.selector).first().hover({ timeout: 5000 });
        break;
      case "navigate":
        await page.goto(action.url, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        await page.waitForTimeout(400);
        break;
      case "wait":
        await page.waitForTimeout(action.ms);
        break;
      case "select":
        await page
          .locator(action.selector)
          .first()
          .selectOption(action.value, { timeout: 5000 });
        break;
      case "key":
        if (action.selector) {
          await page
            .locator(action.selector)
            .first()
            .press(action.key, { timeout: 5000 });
        } else {
          await page.keyboard.press(action.key);
        }
        break;
      case "upload":
        await performUploadRaw(page, action.selector, action.path);
        break;
      case "done":
        // No-op.
        break;
    }
  } catch (err) {
    if (DemoPilotError.isDemoPilotError(err)) throw err;
    if (err instanceof Error) {
      const sel =
        "selector" in action
          ? (action as { selector?: string }).selector ?? action.action
          : action.action;
      const reason = err.message.split("\n")[0]?.trim() ?? err.name;
      throw new DemoPilotError({
        code: "SELECTOR_NOT_FOUND",
        userMessage: `Couldn't ${action.action} "${sel}": ${reason}`,
        retryHint: "manual",
        context: { action: action.action, selector: sel },
        cause: err,
      });
    }
    throw err;
  }
}

async function performUploadRaw(
  page: Page,
  selector: string,
  filePath: string,
): Promise<void> {
  const userLocator = page.locator(selector).first();
  await userLocator.waitFor({ state: "attached", timeout: 5000 }).catch(() => {
    throw Errors.selectorNotFound(selector, 0);
  });

  const isFileInput = await userLocator
    .evaluate(
      (el) =>
        el instanceof HTMLInputElement && el.type.toLowerCase() === "file",
    )
    .catch(() => false);

  let inputLocator = userLocator;
  if (!isFileInput) {
    const descendant = userLocator.locator('input[type="file"]').first();
    if ((await descendant.count()) > 0) {
      inputLocator = descendant;
    } else {
      const pageWide = page.locator('input[type="file"]').first();
      if ((await pageWide.count()) === 0) {
        throw new DemoPilotError({
          code: "SELECTOR_NOT_FOUND",
          userMessage:
            `Upload target "${selector}" is not a file input and the ` +
            'page has no <input type="file"> anywhere. The agent ' +
            "should pick a different selector or check the page state.",
          retryHint: "manual",
          context: { selector },
        });
      }
      inputLocator = pageWide;
    }
  }

  await inputLocator.setInputFiles(filePath, { timeout: 5000 });
}

// ── Accessibility digest (was captureAccessibilityDigest in orchestrator) ──

async function captureAccessibilityDigest(page: Page): Promise<string> {
  try {
    const lines = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type AnyEl = any;
      const MAX = 200;
      const MAX_NAME = 80;
      const out: string[] = [];

      function clip(s: string): string {
        const t = s.replace(/\s+/g, " ").trim();
        return t.length <= MAX_NAME ? t : t.slice(0, MAX_NAME - 1) + "…";
      }

      function isVisible(el: AnyEl): boolean {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        return true;
      }

      function nearbyLabel(el: AnyEl): string {
        const prev = el.previousElementSibling;
        if (prev && prev.tagName === "LABEL" && prev.textContent) {
          return prev.textContent;
        }
        const id = el.id;
        if (id) {
          const lbl = document.querySelector(`label[for="${id}"]`);
          if (lbl?.textContent) return lbl.textContent;
        }
        const parentLabel = el.closest("label");
        if (parentLabel?.textContent) {
          const own = el.textContent ?? "";
          const txt = parentLabel.textContent.replace(own, "").trim();
          if (txt) return txt;
        }
        return "";
      }

      function name(el: AnyEl): string {
        const aria = el.getAttribute("aria-label");
        if (aria) return aria;
        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const ref = document.getElementById(labelledBy);
          if (ref?.textContent) return ref.textContent;
        }
        const tag = el.tagName.toLowerCase();
        const label = nearbyLabel(el);
        if (tag === "input" || tag === "textarea") {
          const placeholder = el.getAttribute("placeholder");
          if (label) return placeholder ? `${label} (${placeholder})` : label;
          if (placeholder) return placeholder;
        }
        if (tag === "select") {
          const selectedText =
            el.options?.[el.selectedIndex]?.textContent?.trim() ?? "";
          if (label) {
            return selectedText
              ? `${label} (currently: ${selectedText})`
              : label;
          }
          return selectedText;
        }
        return el.textContent ?? "";
      }

      function role(el: AnyEl): string {
        const tag = el.tagName.toLowerCase();
        if (tag === "a") return "a";
        if (tag === "button") return "button";
        if (tag === "input") {
          const t = (el.type ?? "").toLowerCase();
          return t ? `input[type=${t}]` : "input";
        }
        if (tag === "textarea") return "textarea";
        if (tag === "select") return "select";
        const explicit = el.getAttribute("role");
        if (explicit) return `${tag}[role=${explicit}]`;
        return tag;
      }

      const sel = "a[href], button, input, textarea, select, [role]";
      const seen = new Set<AnyEl>();
      const all: AnyEl[] = Array.from(document.querySelectorAll(sel));
      for (const el of all) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (out.length >= MAX) break;
        if (!isVisible(el)) continue;
        const r = role(el);
        if (r === "div" || r === "span") continue;
        const n = clip(name(el));
        const flags: string[] = [];
        if (el.disabled) flags.push("disabled");
        const valueRaw = el.value;
        const value =
          typeof valueRaw === "string" && valueRaw.length > 0
            ? ` value="${clip(valueRaw)}"`
            : "";
        const flagStr = flags.length > 0 ? ` [${flags.join(",")}]` : "";
        out.push(`  ${r} "${n}"${value}${flagStr}`);
      }
      return out;
    });
    return lines.length > 0
      ? lines.join("\n")
      : "(no interactive elements found)";
  } catch {
    return "(accessibility snapshot failed)";
  }
}

// ── Standalone helpers exposed for the orchestrator's auto-probe pass ──

/**
 * Probe a URL's content extent in a throwaway headless browser. Used
 * by the orchestrator BEFORE `launch()` to decide the right viewport
 * for a SaaS page that has lots of side whitespace at 1280px.
 *
 * Lives in this driver because it's web-specific (and Playwright-
 * specific). The orchestrator imports it via the Playwright driver
 * module; native drivers won't expose this — they probe differently.
 */
export async function probeContentWidth(
  url: string,
  baseline: { width: number; height: number },
): Promise<{ contentWidth: number; targetWidth: number }> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: baseline });
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    await page.waitForTimeout(800);
    const contentWidth: number = await page.evaluate((vh) => {
      let minLeft = Infinity;
      let maxRight = -Infinity;
      const consider = (r: DOMRect): void => {
        if (r.width < 4 || r.height < 4) return;
        if (r.top > vh || r.bottom < 0) return;
        if (r.left < 0 || r.right > 1e6) return;
        if (r.left < minLeft) minLeft = r.left;
        if (r.right > maxRight) maxRight = r.right;
      };
      const tw = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode: (n) =>
            n.nodeValue && n.nodeValue.trim().length > 0
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_REJECT,
        },
      );
      const range = document.createRange();
      let node: Node | null;
      while ((node = tw.nextNode())) {
        const parent = node.parentElement;
        if (!parent) continue;
        const cs = getComputedStyle(parent);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        if (parseFloat(cs.opacity) === 0) continue;
        try {
          range.selectNode(node);
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length; i++) {
            consider(rects[i] as DOMRect);
          }
        } catch {
          /* detached nodes; ignore */
        }
      }
      const visualSelector =
        "img, svg, video, canvas, button, input, select, textarea, " +
        "a:not(:empty), [role='button'], [role='link'], [role='img']";
      const visualEls = Array.from(
        document.querySelectorAll<HTMLElement>(visualSelector),
      );
      for (const el of visualEls) {
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        if (parseFloat(cs.opacity) === 0) continue;
        consider(el.getBoundingClientRect() as DOMRect);
      }
      if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) {
        return document.documentElement.clientWidth;
      }
      return Math.ceil(maxRight - minLeft);
    }, baseline.height);

    const targetWidth = Math.min(
      baseline.width,
      Math.max(800, contentWidth + 120),
    );
    return { contentWidth, targetWidth };
  } finally {
    await browser.close();
  }
}

// dirname used implicitly by future log helpers; keep import alive.
void dirname;

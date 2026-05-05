// The cinematography layer — DemoPilot's moat per the office-hours pivot.
//
// For each action emitted by the LLM (or scripted in v0):
//   1. Animate a synthetic cursor div from current position to target center
//      (400ms ease-in-out)
//   2. Brief 200ms dwell at target before triggering
//   3. Click ripple animation (radial expand, 300ms fade)
//   4. Execute the action via Playwright (page.click, page.fill, etc)
//   5. 600ms post-action pause for viewer to register
//   6. Record startMs/endMs for ffmpeg caption alignment
//
// The cursor lives in a Shadow DOM root for style isolation, with z-index
// 2147483647 and pointer-events: none. Injected via page.addInitScript so
// it survives page navigations.
//
// Programmatic Playwright clicks DO NOT move the OS cursor. Our cursor is a
// rendered DOM element animated explicitly by the orchestrator before each
// click. The cursor is a video render artifact, not a mouse driver.

import type { Action, ActionTiming } from "demopilot-shared";
import { Errors } from "demopilot-shared";
import type { BrowserContext, Page } from "playwright";

export interface CinematographerConfig {
  /** ms to animate cursor from current position to target. Default 400. */
  cursorAnimationMs?: number;
  /** ms to dwell at target before triggering action. Default 200. */
  dwellMs?: number;
  /** ms to pause after action completes. Default 600. */
  postActionMs?: number;
  /** ms for click ripple animation. Default 300. */
  rippleMs?: number;
  /** Selector resolution timeout. Default 10000. */
  selectorTimeoutMs?: number;
}

const DEFAULTS: Required<CinematographerConfig> = {
  cursorAnimationMs: 400,
  dwellMs: 200,
  postActionMs: 600,
  rippleMs: 300,
  selectorTimeoutMs: 10000,
};

export interface Cinematographer {
  /**
   * Register the cursor init script on the context so it runs in every
   * page navigation. Must be called before the first action that triggers
   * a page load. Sets the timeline epoch for relative startMs/endMs.
   */
  install(context: BrowserContext): Promise<void>;
  perform(page: Page, action: Action): Promise<ActionTiming>;
  getTimeline(): ReadonlyArray<ActionTiming>;
  resetTimeline(): void;
}

/**
 * Build the JS source for the cursor injector that runs in the page context.
 * Returned as a string so we can pass it to `page.addInitScript`. The
 * function reference style isn't used because we want explicit string
 * substitution of timing constants.
 */
function buildCursorInjectorScript(config: Required<CinematographerConfig>): string {
  return `
(function () {
  if (window.__demopilotCursor) return;

  // The init script fires very early — sometimes before <html> is fully
  // parsed. If documentElement is null, defer setup until DOMContentLoaded.
  function setup() {
    if (window.__demopilotCursor) return;
    const root = document.documentElement || document.body;
    if (!root) {
      // Try again on next tick; documentElement should exist after parser
      // creates it.
      setTimeout(setup, 0);
      return;
    }
    install(root);
  }

  if (document.readyState === "loading" && !document.documentElement) {
    document.addEventListener("DOMContentLoaded", setup, { once: true });
  } else {
    setup();
  }

  function install(parent) {
    if (window.__demopilotCursor) return;
    // Shadow-DOM host for style isolation.
    const host = document.createElement("div");
    host.id = "__demopilot_cursor_host";
    host.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647";
    parent.appendChild(host);
    const root = host.attachShadow({ mode: "open" });

  const tpl = document.createElement("template");
  tpl.innerHTML = \`
    <style>
      :host { all: initial; }
      .cursor {
        position: fixed;
        width: 22px;
        height: 26px;
        left: 0;
        top: 0;
        pointer-events: none;
        will-change: transform;
        transform: translate3d(0, 0, 0);
        transition: transform ${config.cursorAnimationMs}ms cubic-bezier(0.4, 0.0, 0.2, 1);
        filter: drop-shadow(0 2px 3px rgba(0,0,0,0.4));
      }
      .ripple {
        position: fixed;
        width: 44px;
        height: 44px;
        border-radius: 50%;
        border: 2px solid rgba(54, 175, 255, 0.85);
        background: rgba(54, 175, 255, 0.12);
        pointer-events: none;
        opacity: 0;
        transform: translate(-50%, -50%) scale(0.4);
        animation: __demopilot_ripple ${config.rippleMs}ms cubic-bezier(0, 0, 0.2, 1) forwards;
      }
      @keyframes __demopilot_ripple {
        0%   { opacity: 1; transform: translate(-50%, -50%) scale(0.4); }
        100% { opacity: 0; transform: translate(-50%, -50%) scale(2.0); }
      }
    </style>
    <div class="cursor">
      <svg width="22" height="26" viewBox="0 0 22 26" xmlns="http://www.w3.org/2000/svg">
        <path d="M1 1 L1 20 L6 16 L9 24 L13 22 L10 14 L18 14 Z"
              fill="white" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/>
      </svg>
    </div>
  \`;
  root.appendChild(tpl.content.cloneNode(true));

  const cursor = root.querySelector(".cursor");
  let currentX = 20;
  let currentY = 20;
  cursor.style.transform = \`translate3d(\${currentX}px, \${currentY}px, 0)\`;

    window.__demopilotCursor = {
      animateTo(x, y, ms) {
        currentX = x;
        currentY = y;
        cursor.style.transitionDuration = (ms || ${config.cursorAnimationMs}) + "ms";
        cursor.style.transform = \`translate3d(\${x}px, \${y}px, 0)\`;
      },
      ripple(x, y) {
        const r = document.createElement("div");
        r.className = "ripple";
        r.style.left = x + "px";
        r.style.top = y + "px";
        root.appendChild(r);
        setTimeout(function () { r.remove(); }, ${config.rippleMs} + 50);
      },
      position() {
        return { x: currentX, y: currentY };
      },
    };
  } // end install
})();
`.trim();
}

class CinematographerImpl implements Cinematographer {
  private readonly config: Required<CinematographerConfig>;
  private readonly script: string;
  private timeline: ActionTiming[] = [];
  private epochMs: number | null = null;

  constructor(config: CinematographerConfig) {
    this.config = { ...DEFAULTS, ...config };
    this.script = buildCursorInjectorScript(this.config);
  }

  async install(context: BrowserContext): Promise<void> {
    // Context-level init script applies to every page (current + future) in
    // the context, including pages opened via window.open or link clicks.
    // Runs before any page script on every navigation, so the cursor
    // reappears after history.pushState, full reloads, etc.
    await context.addInitScript({ content: this.script });
    this.epochMs = Date.now();
  }

  resetTimeline(): void {
    this.timeline = [];
    this.epochMs = Date.now();
  }

  getTimeline(): ReadonlyArray<ActionTiming> {
    return this.timeline;
  }

  async perform(page: Page, action: Action): Promise<ActionTiming> {
    if (this.epochMs === null) {
      throw new Error("Cinematographer.install() must be called before perform()");
    }
    const startMs = Date.now() - this.epochMs;

    try {
      switch (action.action) {
        case "click":
          await this.performClick(page, action.selector);
          break;
        case "type":
          await this.performType(page, action.selector, action.value);
          break;
        case "scroll":
          await this.performScroll(page, action.direction, action.amount);
          break;
        case "hover":
          await this.performHover(page, action.selector);
          break;
        case "navigate":
          await this.performNavigate(page, action.url);
          break;
        case "wait":
          await page.waitForTimeout(action.ms);
          break;
        case "select":
          await this.performSelect(page, action.selector, action.value);
          break;
        case "key":
          await this.performKey(page, action.key, action.selector);
          break;
        case "done":
          // No-op; signals end of demo.
          break;
      }

      const timing: ActionTiming = {
        action,
        startMs,
        endMs: Date.now() - this.epochMs,
        success: true,
      };
      this.timeline.push(timing);
      return timing;
    } catch (err) {
      const timing: ActionTiming = {
        action,
        startMs,
        endMs: Date.now() - this.epochMs,
        success: false,
      };
      this.timeline.push(timing);
      throw err;
    }
  }

  private async performClick(page: Page, selector: string): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);

    // Trigger ripple at the target. Read its center one more time in case
    // the page shifted between animateTo and now.
    const box = await locator.boundingBox();
    if (box) {
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      await page.evaluate(
        ({ x, y }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: { ripple(x: number, y: number): void };
          };
          w.__demopilotCursor.ripple(x, y);
        },
        { x, y },
      );
    }

    await locator.click({ timeout: 5000 });
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performNavigate(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    // Cursor survives via addInitScript reinjection. Brief pause for first paint.
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performType(
    page: Page,
    selector: string,
    value: string,
  ): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);

    // Click the field first so it has focus.
    await locator.click({ timeout: 5000 });
    await page.waitForTimeout(150);

    // page.type emits real key events with delay between chars — looks
    // human-paced in the recording. ~50ms per char is a comfortable speed.
    await locator.pressSequentially(value, { delay: 50 });

    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performHover(page: Page, selector: string): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);
    await locator.hover({ timeout: 5000 });
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performSelect(
    page: Page,
    selector: string,
    value: string,
  ): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);
    await locator.selectOption(value, { timeout: 5000 });
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performKey(
    page: Page,
    key: string,
    selector?: string,
  ): Promise<void> {
    if (selector) {
      const locator = await this.locateAndAnimateTo(page, selector);
      await locator.focus();
    }
    await page.waitForTimeout(150);
    await page.keyboard.press(key);
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performScroll(
    page: Page,
    direction: "up" | "down" | "left" | "right",
    amount: number,
  ): Promise<void> {
    // Cursor stays put for scroll; the page moves. Animate the scroll
    // smoothly via window.scrollBy with behavior:smooth.
    const delta = { x: 0, y: 0 };
    if (direction === "down") delta.y = amount;
    else if (direction === "up") delta.y = -amount;
    else if (direction === "right") delta.x = amount;
    else delta.x = -amount;

    await page.evaluate(
      ({ x, y }) => {
        const w = globalThis as unknown as {
          scrollBy(opts: { left: number; top: number; behavior: "smooth" | "auto" }): void;
        };
        w.scrollBy({ left: x, top: y, behavior: "smooth" });
      },
      delta,
    );
    // Smooth scroll takes ~500ms; wait for it to settle.
    await page.waitForTimeout(700);
    await page.waitForTimeout(this.config.postActionMs);
  }

  /**
   * Resolve a selector, scroll into view if needed, animate the cursor to
   * its center, and wait for the cursor animation + dwell. Returns the
   * locator so the caller can issue the actual interaction.
   */
  private async locateAndAnimateTo(
    page: Page,
    selector: string,
  ): Promise<import("playwright").Locator> {
    const locator = page.locator(selector).first();

    try {
      await locator.waitFor({
        state: "visible",
        timeout: this.config.selectorTimeoutMs,
      });
    } catch {
      throw Errors.selectorNotFound(selector, this.timeline.length);
    }

    await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});

    const box = await locator.boundingBox();
    if (!box) throw Errors.selectorNotFound(selector, this.timeline.length);

    const targetX = Math.round(box.x + box.width / 2);
    const targetY = Math.round(box.y + box.height / 2);

    await page.evaluate(
      ({ x, y, ms }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: { animateTo(x: number, y: number, ms: number): void };
        };
        w.__demopilotCursor.animateTo(x, y, ms);
      },
      { x: targetX, y: targetY, ms: this.config.cursorAnimationMs },
    );

    await page.waitForTimeout(
      this.config.cursorAnimationMs + this.config.dwellMs,
    );

    return locator;
  }
}

export function createCinematographer(
  config: CinematographerConfig = {},
): Cinematographer {
  return new CinematographerImpl(config);
}

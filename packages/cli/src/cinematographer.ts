// The cinematography layer — DemoPilot's actual moat per the design doc.
//
// For each action emitted by the LLM:
//   1. Animate a synthetic cursor div from current position to target center
//      (400ms, ease-in-out)
//   2. Brief 200ms dwell at target before triggering
//   3. Click ripple animation (radial expand, 300ms fade)
//   4. Execute the action via Playwright (page.click, page.type, etc)
//   5. 600ms post-action pause for viewer to register
//   6. Record startMs/endMs for ffmpeg caption alignment
//
// The cursor lives in a Shadow DOM root (style isolation), z-index 2147483647,
// pointer-events: none. Injected via page.addInitScript so it's available
// from the moment the page loads.
//
// Programmatic Playwright clicks DO NOT move the OS cursor. Our cursor is a
// rendered DOM element animated explicitly by the orchestrator before each
// click. The cursor is a video render artifact, not a mouse driver.

import type { Action, ActionTiming } from "demopilot-shared";
import type { Page } from "playwright";

export interface CinematographerConfig {
  /** ms to animate cursor from current position to target. Default 400. */
  cursorAnimationMs?: number;
  /** ms to dwell at target before triggering action. Default 200. */
  dwellMs?: number;
  /** ms to pause after action completes. Default 600. */
  postActionMs?: number;
  /** ms for click ripple animation duration. Default 300. */
  rippleMs?: number;
}

export interface Cinematographer {
  /**
   * Inject the cursor overlay + animation infrastructure into a page.
   * Call once per page (Playwright init script handles re-injection on
   * navigation automatically).
   */
  install(page: Page): Promise<void>;

  /**
   * Execute one action with full cinematography. Returns timing for the
   * ffmpeg caption alignment pass.
   *
   * Throws DemoPilotError on Playwright failure (selector not found, etc).
   * Caller wraps in try/catch and decides retry vs abort.
   */
  perform(page: Page, action: Action): Promise<ActionTiming>;

  /** Get all action timings collected so far (in execution order). */
  getTimeline(): ReadonlyArray<ActionTiming>;
}

/**
 * Construct a cinematographer with the given timing config.
 *
 * TODO Day 1: implement install (init script with cursor SVG + animation
 * helpers), implement perform per action type:
 *   - click: animate cursor → ripple → page.click → pause
 *   - type: animate cursor → page.fill (visible typing) → pause
 *   - scroll: smooth-scroll page, cursor stays put
 *   - hover: animate cursor → hold (no click)
 *   - navigate: page.goto, no cursor work
 *   - wait: just sleep
 *   - select: animate cursor → page.selectOption
 *   - key: animate cursor to selector if present → page.keyboard.press
 *   - done: no-op, signal end
 */
export function createCinematographer(
  config: CinematographerConfig = {},
): Cinematographer {
  // TODO Day 1: implement
  throw new Error("createCinematographer not yet implemented");
  void config;
}

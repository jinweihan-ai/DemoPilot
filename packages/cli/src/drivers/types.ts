// Driver abstraction.
//
// The orchestrator drives ONE thing: a UIDriver. This lets the same
// agent loop, ffmpeg pipeline, voiceover, and stretching machinery
// target Chromium today and an iOS Simulator / Android Emulator
// tomorrow — by swapping the driver implementation, not rewriting
// the rest of DemoPilot.
//
// Three implementations live (or will live) in this directory:
//   playwright.ts   — Chromium via Playwright. Web SaaS demos.
//   xcuitest.ts     — iOS Simulator via WebDriverAgent. Native iOS apps.
//   uiautomator.ts  — Android Emulator via UIAutomator. Native Android apps.
//
// Both record-pass (LLM-driven discovery, no cinematography) and
// run-pass (cinematic rendering) talk to the same interface. Each
// driver implementation decides whether it overlays cursor/ripple
// at runtime (web: shadow DOM injection) or via post-process
// compositing (native: ffmpeg overlay pass at render time).

import type { Action } from "demopilot-shared";

/** Format presets supported by every driver. Drives canvas sizing. */
export type OutputFormat = "youtube" | "tiktok";

/** Options passed to UIDriver.launch. */
export interface DriverLaunchOptions {
  /** Persistent profile / session dir. Web: Chrome user data dir.
   *  iOS: simulator state dir. Android: emulator AVD dir. */
  profileDir: string;
  /** Recording size (web). For native, used as the canvas reference. */
  viewport: { width: number; height: number };
  /** Where the driver should write the recorded video, if any.
   *  null/undefined = no recording (record-pass). */
  recordVideoDir?: string;
  /** Whether to install cinematography overlays (run-pass only). */
  cinematography: boolean;
  /** Output format — drives platform-specific framing decisions. */
  format: OutputFormat;
  /** Headless mode (web). For native, dictates whether the simulator
   *  window is shown. */
  headless: boolean;
  /** Where to save downloaded files. Native equivalent: app's Documents
   *  dir, captured at end. null = ignore downloads. */
  downloadDir: string | null;
  /** Optional starting target — URL for web, bundle ID for native. */
  startTarget?: string;
}

/** Info about a captured download. */
export interface DownloadInfo {
  filename: string;
  savedTo: string;
}

/** Result returned by UIDriver.close(). */
export interface DriverCloseResult {
  /** Path to the recorded video file, if recording was on. */
  videoPath?: string;
  /** Files downloaded during the session. */
  downloads: ReadonlyArray<DownloadInfo>;
}

/** Per-action timing recorded by the cinematographic perform path. */
export interface ActionTimingRecord {
  action: Action;
  startMs: number;
  endMs: number;
  success: boolean;
}

/**
 * Driver capabilities — runtime checks for code that needs to know
 * what the underlying platform supports.
 */
export interface DriverCapabilities {
  /** True if the driver can host a real-time DOM injection (cursor,
   *  ripple, address bar) inside the running app. Web: yes.
   *  iOS/Android: no — overlays are composited in post. */
  supportsRuntimeOverlay: boolean;
  /** True if `currentLocation()` returns a URL. False for native
   *  apps where location is bundle-id + screen-name. */
  hasUrlAddressing: boolean;
  /** True if the driver supports `search_code` over a source root.
   *  Defined per-driver; native ones may grep Swift / Kotlin / Compose. */
  supportsSourceSearch: boolean;
}

/**
 * The contract every driver must satisfy. The orchestrator never
 * imports `playwright`, `simctl`, or `adb` directly — only this
 * interface.
 */
export interface UIDriver {
  /** Static capabilities. */
  readonly capabilities: DriverCapabilities;

  /** Boot the underlying tool (browser/simulator/emulator) and prepare
   *  the first interactive surface. Idempotent within a single instance. */
  launch(opts: DriverLaunchOptions): Promise<void>;

  /** Capture a PNG screenshot of the current visible UI. Used by the
   *  agent loop to feed the LLM. */
  screenshot(): Promise<Buffer>;

  /** Compact text digest of interactable elements. Web: a11y-walked
   *  HTML; iOS: XCUITest tree; Android: UIAutomator tree. Format is
   *  consistent ("<role> "<name>" [flags]") so the LLM doesn't need
   *  per-platform special-casing. */
  accessibilityDigest(): Promise<string>;

  /** Current location string. Web: full URL. Native: "bundleId#screen". */
  currentLocation(): string;

  /** Execute one action with no cinematography (fast, headless-safe).
   *  Used by the record pass. Errors that look like "selector not
   *  found" should be wrapped as DemoPilotError SELECTOR_NOT_FOUND so
   *  the agent retry loop catches them. */
  performRaw(action: Action): Promise<void>;

  /** Execute one action with full cinematography (cursor animation,
   *  ripples, etc. on web; event-stream emission for native).
   *  Returns timing for the rendered timeline. */
  performWithCinematography(action: Action): Promise<ActionTimingRecord>;

  /** Capture-end timeline (all actions performed via
   *  performWithCinematography this session). */
  getTimeline(): ReadonlyArray<ActionTimingRecord>;

  /** Subscribe to download events. Driver fires the callback whenever
   *  a file is saved by a user action. Native drivers may simulate
   *  by polling the app's Documents dir. */
  onDownload(handler: (info: DownloadInfo) => void): void;

  /** Close everything, flush video to disk, return artifact paths. */
  close(): Promise<DriverCloseResult>;
}

/**
 * Driver kinds. New drivers register a string id here so the
 * orchestrator can pick by name.
 */
export type DriverKind = "playwright" | "ios" | "android";

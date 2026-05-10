// iOS Simulator driver via WebDriverAgent (XCUITest framework).
//
// STATUS: STUB — interface only, no implementation.
//
// Real implementation requires:
//   1. WebDriverAgent (WDA) build + launch on the simulator
//      - https://github.com/appium/WebDriverAgent
//      - WDA exposes XCUITest as an HTTP API on a chosen port
//   2. simctl wrapper for boot/install/launch/recordVideo lifecycle
//   3. Action mapping:
//        click       → POST /session/{id}/element/{id}/click  (or /tap)
//        type        → POST /session/{id}/element/{id}/value
//        scroll      → swipe gesture via touch action API
//        navigate    → simctl launch with bundleId; or deep-link via openURL
//        upload      → simctl install of file into app's sandbox; or paste-board
//   4. Accessibility tree → /session/{id}/source returns XML; parse to digest
//   5. Cinematography: ZERO runtime overlay (sandbox forbids it).
//      Driver instead emits a tap-event stream (x, y, t) that the
//      post-process compositor renders as ripple/cursor on top of
//      the simctl-recorded video in ffmpeg.
//   6. recordVideoDir: `xcrun simctl io booted recordVideo <path>`
//      run as a child process; SIGINT to stop and flush.
//
// Estimated effort: 2 weeks for v1 (single simple app demo);
// add another 1 week for the post-compose cinematographer.
//
// When you start: replace this stub with the real class. The
// orchestrator and createDriver factory should need ZERO changes —
// only this file plus a new module under cinematographer/ for the
// compose-mode overlay renderer.

import type { Action } from "demopilot-shared";
import { DemoPilotError } from "demopilot-shared";
import type {
  ActionTimingRecord,
  DownloadInfo,
  DriverCapabilities,
  DriverCloseResult,
  DriverLaunchOptions,
  UIDriver,
} from "./types.js";

export class XCUITestDriver implements UIDriver {
  readonly capabilities: DriverCapabilities = {
    supportsRuntimeOverlay: false, // sandbox; ffmpeg compose instead
    hasUrlAddressing: false, // bundle-id + screen, not URL
    supportsSourceSearch: true, // can grep Swift / Compose Multiplatform
  };

  async launch(_opts: DriverLaunchOptions): Promise<void> {
    throw notImplemented("launch");
  }
  async screenshot(): Promise<Buffer> {
    throw notImplemented("screenshot");
  }
  async accessibilityDigest(): Promise<string> {
    throw notImplemented("accessibilityDigest");
  }
  currentLocation(): string {
    throw notImplemented("currentLocation");
  }
  async performRaw(_action: Action): Promise<void> {
    throw notImplemented("performRaw");
  }
  async performWithCinematography(_action: Action): Promise<ActionTimingRecord> {
    throw notImplemented("performWithCinematography");
  }
  getTimeline(): ReadonlyArray<ActionTimingRecord> {
    return [];
  }
  onDownload(_handler: (info: DownloadInfo) => void): void {
    // iOS apps download to their sandbox; we can't observe in real
    // time. The real driver would poll the app's Documents dir at
    // close() and synthesize DownloadInfo records.
  }
  async close(): Promise<DriverCloseResult> {
    throw notImplemented("close");
  }
}

function notImplemented(method: string): DemoPilotError {
  return new DemoPilotError({
    code: "UNSUPPORTED_ACTION",
    userMessage:
      `iOS XCUITest driver: ${method} is not yet implemented. ` +
      "See packages/cli/src/drivers/xcuitest.ts for the implementation roadmap. " +
      "Use --driver playwright (the default) for web demos in the meantime.",
    retryHint: "never",
  });
}

// Android Emulator driver via UIAutomator + adb.
//
// STATUS: STUB — interface only, no implementation.
//
// Real implementation requires:
//   1. adb wrapper for boot/install/launch lifecycle
//      - `adb devices` to find the emulator
//      - `adb install -r app.apk` to install
//      - `adb shell am start -n <packageName>/<activityName>` to launch
//   2. UIAutomator-via-HTTP: Appium's android-uiautomator2-driver, or a
//      direct uiautomator2 server installed on the emulator. Exposes
//      element queries + gestures over HTTP.
//   3. Action mapping:
//        click       → element.click() via UIAutomator
//        type        → element.text = "..."
//        scroll      → swipe gesture
//        navigate    → adb shell am start ... or deep link via VIEW intent
//        back        → adb shell input keyevent 4 (KEYCODE_BACK)
//        home        → adb shell input keyevent 3 (KEYCODE_HOME)
//   4. Accessibility tree → device.dumpWindowHierarchy() returns XML;
//      parse to a Compose-aware digest (testTag / contentDescription).
//   5. Cinematography: same approach as iOS — emit tap-event stream,
//      compose overlays in ffmpeg post-process.
//   6. Recording: `adb shell screenrecord` has a 3-MINUTE CEILING and
//      a 4MB file size cap before re-segmenting. For longer demos, run
//      multiple consecutive screenrecord processes and concat them
//      with ffmpeg in close(). scrcpy-record is an alternative for
//      unlimited length but adds a dependency.
//
// Estimated effort: 1.5 weeks (post-iOS, since cinematographer
// compose mode + driver abstraction are already in place).
//
// When you start: replace this stub with the real class. Same as iOS,
// the orchestrator should need ZERO changes — only this file.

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

export class UIAutomatorDriver implements UIDriver {
  readonly capabilities: DriverCapabilities = {
    supportsRuntimeOverlay: false,
    hasUrlAddressing: false,
    supportsSourceSearch: true, // can grep Kotlin / Compose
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
    // Android downloads land in /storage/emulated/0/Download or app
    // sandbox. The real driver would `adb pull` at close() and
    // synthesize DownloadInfo records.
  }
  async close(): Promise<DriverCloseResult> {
    throw notImplemented("close");
  }
}

function notImplemented(method: string): DemoPilotError {
  return new DemoPilotError({
    code: "UNSUPPORTED_ACTION",
    userMessage:
      `Android UIAutomator driver: ${method} is not yet implemented. ` +
      "See packages/cli/src/drivers/uiautomator.ts for the implementation roadmap. " +
      "Use --driver playwright (the default) for web demos in the meantime.",
    retryHint: "never",
  });
}

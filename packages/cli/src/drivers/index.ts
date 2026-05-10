// Driver factory + public API.
//
// Pick a driver by kind. The orchestrator uses createDriver() for both
// record and run passes, never importing platform-specific modules.

import type { DriverKind, UIDriver } from "./types.js";
import { PlaywrightDriver } from "./playwright.js";
import { XCUITestDriver } from "./xcuitest.js";
import { UIAutomatorDriver } from "./uiautomator.js";

export type {
  ActionTimingRecord,
  DownloadInfo,
  DriverCapabilities,
  DriverCloseResult,
  DriverKind,
  DriverLaunchOptions,
  OutputFormat,
  UIDriver,
} from "./types.js";

export { probeContentWidth } from "./playwright.js";

export function createDriver(kind: DriverKind): UIDriver {
  switch (kind) {
    case "playwright":
      return new PlaywrightDriver();
    case "ios":
      return new XCUITestDriver();
    case "android":
      return new UIAutomatorDriver();
  }
}

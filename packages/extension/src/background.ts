// Pre-pivot recorder service worker removed. The AI-driven architecture
// uses the side panel as the input UI and a local Node daemon as the
// runtime. The service worker's role shrinks dramatically:
//
// v1 service worker responsibilities (Days 3-7):
//   - Open the side panel on chrome.action.onClicked (Chrome side_panel API)
//   - Bridge messages between side panel and the native messaging host
//     (chrome.runtime.connectNative for daemon spawn + secret handoff)
//
// No event capture, no step list, no chrome.storage.session persistence.

console.log("[demopilot] background service worker (post-pivot stub)");

export {};

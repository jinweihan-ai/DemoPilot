// Service worker — holds in-memory step list, persists to chrome.storage.session
// for idle-termination resilience. See eng review decision 5C (SPA navigation
// hooks via chrome.webNavigation.onHistoryStateUpdated).
//
// TODO Day 1-2: implement message handlers for events from content.ts,
// chrome.storage.session restore on wake-up, and JSON export to Downloads.

console.log("[demopilot] background service worker loaded");

export {};

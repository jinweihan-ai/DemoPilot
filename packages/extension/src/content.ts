// Content script — injected into every page (all_frames: true for iframe support
// per eng review 5F). Captures click, input, change events. Hooks pushState/
// popstate for SPA navigation per 5C. Sends events to service worker via
// chrome.runtime.sendMessage.
//
// Selector strategy (eng review decision):
//   1. text=<unique visible text> — most stable
//   2. [data-testid] / [aria-label] — stable when present
//   3. shortest unique CSS via @medv/finder — fallback
//
// Password fields detected via input[type=password] — value replaced with
// {{PASSWORD}} placeholder (eng review 1B + 5D).
//
// URL scrubbing: query params matching /[?&](token|session|key|api[_-]?key)=/
// are stripped before sending to service worker (eng review 1B).
//
// TODO Day 1-2: implement event capture + selector resolution + URL scrubbing.

console.log("[demopilot] content script loaded on", location.href);

export {};

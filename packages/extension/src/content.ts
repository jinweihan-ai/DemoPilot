// Pre-pivot recorder content script removed. The AI-driven architecture
// does not capture user actions on the page — the LLM emits actions, the
// orchestrator (in the local daemon) executes them in a separate Playwright
// browser using the dedicated profile.
//
// The content script may not even be needed in v1: the side panel UX talks
// to the daemon via native messaging, not via injected content. Keeping
// this file as an empty stub so the manifest content_scripts entry doesn't
// 404 if it survives v1 manifest cleanup. v1 prep (Days 3-7) will likely
// remove the content_scripts entry from manifest.json entirely.

export {};

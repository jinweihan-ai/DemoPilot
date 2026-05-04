// Popup UI — three states: idle, recording, complete.
// See DESIGN.md "Popup-Specific Spec" and approved mockup at
// ~/.gstack/projects/DemoPilot/designs/launch-artifacts-20260503/popup-/variant-C.png
//
// TODO Day 1-2: render initial idle state, wire Start button to send
// message to service worker, render step list from service worker state,
// handle Stop, render Complete state with editable captions.

const app = document.getElementById("app");
if (app) {
  app.textContent = "DemoPilot — popup placeholder";
}

export {};

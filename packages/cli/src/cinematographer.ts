// The cinematography layer — DemoPilot's moat per the office-hours pivot.
//
// For each action emitted by the LLM (or scripted in v0):
//   1. Animate a synthetic cursor div from current position to target center
//      (400ms ease-in-out)
//   2. Brief 200ms dwell at target before triggering
//   3. Click ripple animation (radial expand, 300ms fade)
//   4. Execute the action via Playwright (page.click, page.fill, etc)
//   5. 600ms post-action pause for viewer to register
//   6. Record startMs/endMs for ffmpeg caption alignment
//
// The cursor lives in a Shadow DOM root for style isolation, with z-index
// 2147483647 and pointer-events: none. Injected via page.addInitScript so
// it survives page navigations.
//
// Programmatic Playwright clicks DO NOT move the OS cursor. Our cursor is a
// rendered DOM element animated explicitly by the orchestrator before each
// click. The cursor is a video render artifact, not a mouse driver.

import type { Action, ActionTiming } from "demopilot-shared";
import { Errors } from "demopilot-shared";
import type { BrowserContext, Page } from "playwright";

export interface CinematographerConfig {
  /** ms to animate cursor from current position to target. Default 400. */
  cursorAnimationMs?: number;
  /** ms to dwell at target before triggering action. Default 200. */
  dwellMs?: number;
  /** ms to pause after action completes. Default 600. */
  postActionMs?: number;
  /** ms for click ripple animation. Default 300. */
  rippleMs?: number;
  /** Selector resolution timeout. Default 10000. */
  selectorTimeoutMs?: number;
  /**
   * ms the faux dropdown overlay stays open before the cursor moves to
   * the target option. Long enough for a viewer to scan the choices.
   */
  dropdownOpenMs?: number;
  /**
   * ms the dropdown stays visible AFTER the cursor lands on the chosen
   * option (with that option highlighted) before it closes and the value
   * commits. This is the "saw it click" beat.
   */
  dropdownPickMs?: number;
  /**
   * ms the faux file picker stays open after appearing, before the
   * cursor starts moving to the target file row.
   */
  filePickerOpenMs?: number;
}

const DEFAULTS: Required<CinematographerConfig> = {
  // Slower than 400 — viewer sees a real trajectory, not a teleport.
  // requestAnimationFrame interpolation makes movement frame-perfect.
  cursorAnimationMs: 700,
  // Longer dwell at target before the click — looks deliberate.
  dwellMs: 300,
  // After-action pause: long enough for a popover/dropdown to settle and
  // for the viewer to register the result.
  postActionMs: 900,
  rippleMs: 350,
  selectorTimeoutMs: 10000,
  // Dropdown stays open ~1.4s before the cursor starts traveling toward
  // the chosen option — long enough to read 5-7 options.
  dropdownOpenMs: 1400,
  // Cursor pauses on the highlighted option for ~600ms before the
  // dropdown closes and the value commits.
  dropdownPickMs: 600,
  // File picker stays open ~600ms after appearing before the cursor
  // starts moving to the target file. Long enough that the picker
  // visibly "lands" first.
  filePickerOpenMs: 600,
};

export interface Cinematographer {
  /**
   * Register the cursor init script on the context so it runs in every
   * page navigation. Must be called before the first action that triggers
   * a page load. Sets the timeline epoch for relative startMs/endMs.
   */
  install(context: BrowserContext): Promise<void>;
  perform(page: Page, action: Action): Promise<ActionTiming>;
  getTimeline(): ReadonlyArray<ActionTiming>;
  resetTimeline(): void;
  /**
   * Flash the faux download notification at the bottom-left of the
   * viewport. The orchestrator calls this from its Page `download` event
   * listener so the viewer sees something happen on screen when files
   * land on disk.
   */
  showDownload(page: Page, filename: string): Promise<void>;
  /**
   * Flash the faux upload notification (mirror of showDownload). Called
   * by the cinematographer's own performUpload after setInputFiles
   * commits, so the viewer sees the file appearing on the page.
   */
  showUpload(page: Page, filename: string): Promise<void>;
}

/**
 * Build the JS source for the cursor injector that runs in the page context.
 * Returned as a string so we can pass it to `page.addInitScript`. The
 * function reference style isn't used because we want explicit string
 * substitution of timing constants.
 */
function buildCursorInjectorScript(config: Required<CinematographerConfig>): string {
  return `
(function () {
  if (window.__demopilotCursor) return;

  // Init scripts run at document_start — before the parser has created
  // <html>. We can't wait for DOMContentLoaded (that fires AFTER the
  // page has parsed and rendered many frames; that's the source of the
  // visible flash). Instead, MutationObserver fires synchronously the
  // moment the parser creates documentElement, before any visible
  // content paints.
  function start() {
    if (document.documentElement) {
      install(document.documentElement);
      return;
    }
    if (typeof MutationObserver === "function") {
      const obs = new MutationObserver(function () {
        if (document.documentElement) {
          obs.disconnect();
          install(document.documentElement);
        }
      });
      obs.observe(document, { childList: true });
    } else {
      // Pre-2014 browsers; we don't actually support these.
      const id = setInterval(function () {
        if (document.documentElement) {
          clearInterval(id);
          install(document.documentElement);
        }
      }, 4);
    }
  }
  start();

  function install(parent) {
    if (window.__demopilotCursor) return;

    // Push the page's content down by the chrome bar's height so the
    // bar sits ABOVE the page instead of OVER it. The chrome bar
    // overlay (in shadow DOM below) is position:fixed at top:0 with
    // height 38px; adding padding-top of the same amount on the
    // <html> element offsets the page's content. Body, fixed
    // descendants of html, and viewport-relative units (vh) are NOT
    // affected by html's padding — only normal-flow content inside
    // <body> shifts. Most SaaS pages don't have viewport-fixed top
    // elements, so this works cleanly. (For pages with sticky/fixed
    // headers, the overlay still covers them — accepted limitation.)
    function offsetPageForChromeBar() {
      if (document.getElementById("__demopilot_page_offset")) return;
      const style = document.createElement("style");
      style.id = "__demopilot_page_offset";
      style.textContent =
        "html { padding-top: 38px !important; box-sizing: border-box !important; }";
      (document.head || document.documentElement).appendChild(style);
    }
    offsetPageForChromeBar();

    const host = document.createElement("div");
    host.id = "__demopilot_overlay_host";
    host.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647";
    parent.appendChild(host);
    const root = host.attachShadow({ mode: "open" });

    const tpl = document.createElement("template");
    tpl.innerHTML = \`
      <style>
        :host { all: initial; }

        /* === Faux Chrome address bar at top === */
        .chrome-bar {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          height: 38px;
          background: linear-gradient(180deg, #DEE1E6 0%, #DEE1E6 100%);
          border-bottom: 1px solid #B0B5BD;
          display: flex;
          align-items: center;
          padding: 0 12px;
          gap: 10px;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
          z-index: 2147483646;
          box-sizing: border-box;
        }
        .chrome-traffic { display: flex; gap: 8px; align-items: center; margin-right: 4px; }
        .chrome-dot { width: 12px; height: 12px; border-radius: 50%; }
        .chrome-dot.red    { background: #FF5F56; border: 0.5px solid #E0443E; }
        .chrome-dot.yellow { background: #FFBD2E; border: 0.5px solid #DEA123; }
        .chrome-dot.green  { background: #27C93F; border: 0.5px solid #1AAB29; }

        .chrome-arrows { display: flex; gap: 4px; color: #5F6368; }
        .chrome-arrow { width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; border-radius: 50%; font-size: 16px; }
        .chrome-arrow.disabled { color: #B0B5BD; }

        .chrome-url {
          flex: 1;
          height: 26px;
          background: #FFFFFF;
          border: 1px solid #C8CCD1;
          border-radius: 13px;
          padding: 0 12px;
          display: flex;
          align-items: center;
          font-size: 12px;
          color: #202124;
          overflow: hidden;
          white-space: nowrap;
          text-overflow: ellipsis;
          font-feature-settings: "tnum";
        }
        .chrome-url .lock {
          width: 12px;
          height: 12px;
          margin-right: 6px;
          color: #5F6368;
          flex: 0 0 12px;
        }
        .chrome-url .scheme { color: #5F6368; }
        .chrome-url .host { color: #202124; font-weight: 500; }
        .chrome-url .rest { color: #5F6368; }

        /* === Faux download bar at bottom === */
        .download-bar {
          position: fixed;
          left: 12px;
          bottom: 12px;
          background: #FFFFFF;
          border: 1px solid #C8CCD1;
          border-radius: 8px;
          padding: 8px 14px;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
          font-size: 12px;
          color: #202124;
          box-shadow: 0 4px 16px rgba(0,0,0,0.15);
          display: flex;
          align-items: center;
          gap: 10px;
          opacity: 0;
          transform: translateY(8px);
          transition: opacity 280ms ease-out, transform 280ms ease-out;
          z-index: 2147483646;
          max-width: 360px;
        }
        .download-bar.show {
          opacity: 1;
          transform: translateY(0);
        }
        .download-bar .icon {
          width: 16px;
          height: 16px;
          color: #1A73E8;
        }
        .download-bar .filename {
          color: #202124;
          font-weight: 500;
          overflow: hidden;
          white-space: nowrap;
          text-overflow: ellipsis;
        }
        .download-bar .label {
          color: #5F6368;
          flex: 0 0 auto;
        }

        /* === Faux native dropdown overlay === */
        .dropdown {
          position: fixed;
          background: #FFFFFF;
          border: 1px solid #B0B5BD;
          border-radius: 6px;
          box-shadow: 0 8px 24px rgba(0,0,0,0.18), 0 1px 3px rgba(0,0,0,0.06);
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
          font-size: 13px;
          color: #202124;
          padding: 4px 0;
          z-index: 2147483645;
          opacity: 0;
          transform: translateY(-4px) scale(0.98);
          transform-origin: top center;
          transition: opacity 140ms ease-out, transform 140ms ease-out;
          overflow: hidden;
          box-sizing: border-box;
        }
        .dropdown.show {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
        .dropdown .item {
          padding: 7px 14px;
          line-height: 18px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dropdown .item.highlight {
          background: #1A73E8;
          color: #FFFFFF;
        }
        .dropdown .ellipsis {
          padding: 4px 14px;
          color: #B0B5BD;
          font-size: 11px;
        }

        /* === Faux macOS file picker === */
        .filepicker-backdrop {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.18);
          z-index: 2147483640;
          opacity: 0;
          transition: opacity 200ms ease-out;
          pointer-events: none;
        }
        .filepicker-backdrop.show { opacity: 1; }
        .filepicker {
          position: fixed;
          left: 50%;
          top: 50%;
          transform: translate(-50%, -50%) scale(0.96);
          width: 560px;
          height: 380px;
          background: #ECECEC;
          border-radius: 10px;
          box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35);
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
          font-size: 13px;
          color: #1F1F1F;
          z-index: 2147483641;
          display: flex;
          flex-direction: column;
          opacity: 0;
          transition: opacity 200ms ease-out, transform 200ms cubic-bezier(0.2, 0.7, 0.3, 1.2);
          overflow: hidden;
        }
        .filepicker.show {
          opacity: 1;
          transform: translate(-50%, -50%) scale(1);
        }
        .filepicker-titlebar {
          height: 32px;
          background: linear-gradient(180deg, #E8E8E8 0%, #DCDCDC 100%);
          border-bottom: 1px solid #B0B5BD;
          display: flex;
          align-items: center;
          padding: 0 14px;
          gap: 8px;
        }
        .filepicker-titlebar .traffic { display: flex; gap: 6px; }
        .filepicker-titlebar .dot { width: 11px; height: 11px; border-radius: 50%; }
        .filepicker-titlebar .dot.red { background: #FF5F56; border: 0.5px solid #E0443E; }
        .filepicker-titlebar .dot.yellow { background: #FFBD2E; border: 0.5px solid #DEA123; }
        .filepicker-titlebar .dot.green { background: #27C93F; border: 0.5px solid #1AAB29; }
        .filepicker-titlebar .title {
          flex: 1;
          text-align: center;
          font-size: 12px;
          font-weight: 600;
          color: #4D4D4D;
          letter-spacing: -0.01em;
        }
        .filepicker-body {
          flex: 1;
          display: flex;
          background: #F5F5F5;
          overflow: hidden;
        }
        .filepicker-sidebar {
          width: 160px;
          border-right: 1px solid #C8CCD1;
          background: #ECECEC;
          padding: 10px 6px;
        }
        .filepicker-sidebar .sb-section {
          font-size: 10px;
          font-weight: 700;
          color: #8A8A8A;
          letter-spacing: 0.04em;
          text-transform: uppercase;
          padding: 6px 8px 4px;
        }
        .filepicker-sidebar .sb-item {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 5px 8px;
          border-radius: 5px;
          color: #1F1F1F;
        }
        .filepicker-sidebar .sb-item.active {
          background: #B5C9E8;
          color: #1F1F1F;
        }
        .filepicker-sidebar .sb-item svg {
          width: 14px;
          height: 14px;
          flex: 0 0 14px;
          color: #5F6368;
        }
        .filepicker-sidebar .sb-item.active svg { color: #1F1F1F; }
        .filepicker-list {
          flex: 1;
          overflow: hidden;
          padding: 4px 0;
        }
        .filepicker-list .row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 6px 14px;
          color: #1F1F1F;
          line-height: 18px;
        }
        .filepicker-list .row.highlight {
          background: #1A73E8;
          color: #FFFFFF;
        }
        .filepicker-list .row .icon {
          width: 18px;
          height: 18px;
          flex: 0 0 18px;
          color: #5F6368;
        }
        .filepicker-list .row.highlight .icon { color: #FFFFFF; }
        .filepicker-list .row .name {
          flex: 1;
          overflow: hidden;
          white-space: nowrap;
          text-overflow: ellipsis;
        }
        .filepicker-list .row .meta {
          color: #8A8A8A;
          font-size: 11px;
        }
        .filepicker-list .row.highlight .meta { color: rgba(255,255,255,0.85); }
        .filepicker-footer {
          display: flex;
          align-items: center;
          justify-content: flex-end;
          gap: 8px;
          padding: 10px 14px;
          background: #ECECEC;
          border-top: 1px solid #C8CCD1;
        }
        .filepicker-footer .btn {
          height: 26px;
          padding: 0 16px;
          border-radius: 5px;
          border: 1px solid #B0B5BD;
          background: linear-gradient(180deg, #FFFFFF 0%, #F2F2F2 100%);
          color: #1F1F1F;
          font-size: 12px;
          font-weight: 500;
          cursor: default;
        }
        .filepicker-footer .btn.primary {
          background: linear-gradient(180deg, #4A90E8 0%, #1A73E8 100%);
          border-color: #1561C7;
          color: #FFFFFF;
          font-weight: 600;
        }
        .filepicker-footer .btn.primary.disabled {
          background: linear-gradient(180deg, #C5D7F1 0%, #A8C2EE 100%);
          border-color: #A8C2EE;
          color: rgba(255, 255, 255, 0.85);
        }

        /* === Cursor === */
        .cursor {
          position: fixed;
          width: 16px;
          height: 22px;
          left: 0;
          top: 0;
          pointer-events: none;
          will-change: transform;
          transform: translate3d(20px, 50px, 0);
          filter: drop-shadow(0 1px 2px rgba(0,0,0,0.35));
        }
        .ripple {
          position: fixed;
          width: 36px;
          height: 36px;
          border-radius: 50%;
          border: 2px solid rgba(54, 175, 255, 0.85);
          background: rgba(54, 175, 255, 0.10);
          pointer-events: none;
          opacity: 0;
          transform: translate(-50%, -50%) scale(0.4);
          animation: __demopilot_ripple ${config.rippleMs}ms cubic-bezier(0, 0, 0.2, 1) forwards;
        }
        @keyframes __demopilot_ripple {
          0%   { opacity: 1; transform: translate(-50%, -50%) scale(0.4); }
          100% { opacity: 0; transform: translate(-50%, -50%) scale(2.0); }
        }

        /* Scroll hint: pill that sits next to the cursor while a scroll
           is in progress. Tells the viewer "the user is scrolling here"
           since the cursor itself doesn't move. The arrow inside pulses
           in the scroll direction so it's visually unmistakable. */
        .scroll-hint {
          position: fixed;
          left: 0;
          top: 0;
          background: rgba(0, 0, 0, 0.78);
          color: #fff;
          border-radius: 18px;
          padding: 7px 13px 7px 11px;
          display: flex;
          align-items: center;
          gap: 8px;
          font: 600 13px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
          line-height: 1;
          pointer-events: none;
          opacity: 0;
          transition: opacity 180ms ease;
          will-change: transform, opacity;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
        }
        .scroll-hint.show { opacity: 1; }
        .scroll-hint .scroll-arrow {
          font-size: 16px;
          line-height: 1;
          display: inline-block;
          animation: __demopilot_scroll_pulse_down 0.7s ease-in-out infinite;
        }
        .scroll-hint.up    .scroll-arrow { animation-name: __demopilot_scroll_pulse_up; }
        .scroll-hint.left  .scroll-arrow { animation-name: __demopilot_scroll_pulse_left; }
        .scroll-hint.right .scroll-arrow { animation-name: __demopilot_scroll_pulse_right; }
        @keyframes __demopilot_scroll_pulse_down {
          0%, 100% { transform: translateY(0);   opacity: 0.7; }
          50%      { transform: translateY(4px); opacity: 1;   }
        }
        @keyframes __demopilot_scroll_pulse_up {
          0%, 100% { transform: translateY(0);    opacity: 0.7; }
          50%      { transform: translateY(-4px); opacity: 1;   }
        }
        @keyframes __demopilot_scroll_pulse_left {
          0%, 100% { transform: translateX(0);    opacity: 0.7; }
          50%      { transform: translateX(-4px); opacity: 1;   }
        }
        @keyframes __demopilot_scroll_pulse_right {
          0%, 100% { transform: translateX(0);   opacity: 0.7; }
          50%      { transform: translateX(4px); opacity: 1;   }
        }
      </style>

      <div class="chrome-bar">
        <div class="chrome-traffic">
          <div class="chrome-dot red"></div>
          <div class="chrome-dot yellow"></div>
          <div class="chrome-dot green"></div>
        </div>
        <div class="chrome-arrows">
          <div class="chrome-arrow disabled">‹</div>
          <div class="chrome-arrow disabled">›</div>
          <div class="chrome-arrow">⟳</div>
        </div>
        <div class="chrome-url">
          <svg class="lock" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2">
            <rect x="2.5" y="5" width="7" height="5" rx="1"/>
            <path d="M4 5 V3.5 a2 2 0 0 1 4 0 V5"/>
          </svg>
          <span class="urltext"></span>
        </div>
      </div>

      <div class="download-bar">
        <svg class="icon arrow-down" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M8 2 V11 M4 8 L8 12 L12 8 M3 13 H13"/>
        </svg>
        <svg class="icon arrow-up" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" style="display:none">
          <path d="M8 14 V5 M4 8 L8 4 L12 8 M3 3 H13"/>
        </svg>
        <span class="filename"></span>
        <span class="label">Downloaded</span>
      </div>

      <div class="cursor">
        <svg width="16" height="22" viewBox="0 0 16 22" xmlns="http://www.w3.org/2000/svg">
          <!-- Real macOS-style pointer: thinner, taller proportions -->
          <path d="M1 1 L1 16 L4.5 13 L7 19.5 L9.5 18.5 L7.2 12.5 L12.5 12.5 Z"
                fill="#FFFFFF" stroke="#1F1F1F" stroke-width="1" stroke-linejoin="round"/>
        </svg>
      </div>
    \`;
    root.appendChild(tpl.content.cloneNode(true));

    const cursor = root.querySelector(".cursor");
    const urlText = root.querySelector(".urltext");
    const downloadBar = root.querySelector(".download-bar");
    const downloadFilename = root.querySelector(".download-bar .filename");
    const downloadLabel = root.querySelector(".download-bar .label");
    const arrowDown = root.querySelector(".download-bar .arrow-down");
    const arrowUp = root.querySelector(".download-bar .arrow-up");

    // === Cursor position state, persisted across same-origin navigations ===
    let currentX, currentY;
    try {
      const stored = sessionStorage.getItem("__demopilotCursorPos");
      if (stored) {
        const p = JSON.parse(stored);
        currentX = p.x; currentY = p.y;
      }
    } catch (_) {}
    if (typeof currentX !== "number") currentX = 20;
    if (typeof currentY !== "number") currentY = 50;
    cursor.style.transform = \`translate3d(\${currentX}px, \${currentY}px, 0)\`;

    function persistPosition() {
      try {
        sessionStorage.setItem("__demopilotCursorPos", JSON.stringify({ x: currentX, y: currentY }));
      } catch (_) {}
    }

    // === Address bar URL renderer ===
    function renderUrl() {
      try {
        const u = new URL(window.location.href);
        urlText.innerHTML = "";
        const scheme = document.createElement("span");
        scheme.className = "scheme";
        scheme.textContent = u.protocol + "//";
        const host = document.createElement("span");
        host.className = "host";
        host.textContent = u.host;
        const rest = document.createElement("span");
        rest.className = "rest";
        rest.textContent = u.pathname + u.search + u.hash;
        urlText.appendChild(scheme);
        urlText.appendChild(host);
        urlText.appendChild(rest);
      } catch (_) {
        urlText.textContent = window.location.href;
      }
    }
    renderUrl();
    window.addEventListener("popstate", renderUrl);
    window.addEventListener("hashchange", renderUrl);
    // Hook history.pushState / replaceState so SPA nav updates the bar.
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function () { const r = origPush.apply(this, arguments); renderUrl(); return r; };
    history.replaceState = function () { const r = origReplace.apply(this, arguments); renderUrl(); return r; };

    // === Ease cubic-in-out for cursor animation ===
    function easeInOutCubic(t) {
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    }

    let activeAnimation = null;

    window.__demopilotCursor = {
      animateTo(x, y, ms) {
        // Cancel any in-flight animation so we don't double-animate.
        if (activeAnimation) {
          cancelAnimationFrame(activeAnimation);
          activeAnimation = null;
        }
        const startX = currentX;
        const startY = currentY;
        const startT = performance.now();
        const duration = ms || ${config.cursorAnimationMs};
        const target = { x: x, y: y };

        function step(t) {
          const p = Math.min(1, (t - startT) / duration);
          const e = easeInOutCubic(p);
          // Slight arc: curve perpendicular to the straight-line path so
          // the trajectory looks more natural than a ruler-line.
          const dx = target.x - startX;
          const dy = target.y - startY;
          const dist = Math.sqrt(dx * dx + dy * dy);
          // Arc amplitude ≈ 8% of distance, capped at 40px. Looks natural
          // on long paths; barely visible on short ones.
          const arcAmp = Math.min(40, dist * 0.08);
          // Perpendicular direction: normalize (dx,dy) and rotate 90°.
          const nx = dist > 0 ? -dy / dist : 0;
          const ny = dist > 0 ?  dx / dist : 0;
          const arc = arcAmp * Math.sin(Math.PI * p);

          const cx = startX + dx * e + nx * arc;
          const cy = startY + dy * e + ny * arc;
          cursor.style.transform = \`translate3d(\${cx}px, \${cy}px, 0)\`;
          // Track position EVERY frame, not just at p=1. Anyone who
          // reads currentX/currentY mid-animation (e.g. showScrollHint
          // racing the 700ms waitForTimeout in headless) gets the
          // actual visual position instead of the stale start value.
          currentX = cx;
          currentY = cy;
          if (p < 1) {
            activeAnimation = requestAnimationFrame(step);
          } else {
            // Snap to exact target so floating-point error doesn't
            // leave us a fraction-of-a-pixel off, then persist.
            currentX = target.x;
            currentY = target.y;
            persistPosition();
            activeAnimation = null;
          }
        }
        activeAnimation = requestAnimationFrame(step);
      },
      ripple(x, y) {
        const r = document.createElement("div");
        r.className = "ripple";
        r.style.left = x + "px";
        r.style.top = y + "px";
        root.appendChild(r);
        setTimeout(function () { r.remove(); }, ${config.rippleMs} + 50);
      },
      position() {
        return { x: currentX, y: currentY };
      },
      // Show a small "Scroll ↓" pill next to the cursor while a scroll
      // is in progress. Direction is "up" | "down" | "left" | "right".
      // The arrow inside pulses in that direction so the viewer
      // unmistakably reads it as "scrolling".
      showScrollHint(direction) {
        let hint = root.querySelector(".scroll-hint");
        if (!hint) {
          hint = document.createElement("div");
          hint.className = "scroll-hint";
          const arr = document.createElement("span");
          arr.className = "scroll-arrow";
          const lbl = document.createElement("span");
          lbl.className = "scroll-label";
          lbl.textContent = "Scroll";
          hint.appendChild(arr);
          hint.appendChild(lbl);
          root.appendChild(hint);
        }
        const dir = direction || "down";
        const arr = hint.querySelector(".scroll-arrow");
        if (arr) {
          arr.textContent =
            dir === "up"    ? "↑" :
            dir === "left"  ? "←" :
            dir === "right" ? "→" :
                              "↓";
        }
        hint.classList.remove("up", "down", "left", "right");
        hint.classList.add(dir);
        // Position the pill just below-right of the cursor tip. Cursor
        // is 16x22 anchored at top-left, so tip is at (currentX, currentY).
        // Pill goes 22px right, 8px down from the tip.
        hint.style.transform = "translate3d(" + (currentX + 22) + "px, " + (currentY + 8) + "px, 0)";
        // Force-reflow so the transition fires from opacity:0.
        // eslint-disable-next-line no-unused-expressions
        hint.offsetHeight;
        hint.classList.add("show");
      },
      hideScrollHint() {
        const hint = root.querySelector(".scroll-hint");
        if (hint) hint.classList.remove("show");
      },
      showDownload(filename) {
        if (downloadFilename) downloadFilename.textContent = filename;
        if (downloadLabel) downloadLabel.textContent = "Downloaded";
        if (arrowDown) arrowDown.style.display = "";
        if (arrowUp) arrowUp.style.display = "none";
        if (downloadBar) {
          downloadBar.classList.add("show");
          setTimeout(function () {
            if (downloadBar) downloadBar.classList.remove("show");
          }, 4000);
        }
      },
      showUpload(filename) {
        if (downloadFilename) downloadFilename.textContent = filename;
        if (downloadLabel) downloadLabel.textContent = "Uploaded";
        if (arrowDown) arrowDown.style.display = "none";
        if (arrowUp) arrowUp.style.display = "";
        if (downloadBar) {
          downloadBar.classList.add("show");
          setTimeout(function () {
            if (downloadBar) downloadBar.classList.remove("show");
          }, 4000);
        }
      },
      // Render a faux native-dropdown overlay below the select. Shows up
      // to ITEM_BUDGET options around the highlighted one, with the
      // chosen value styled like the OS's hover-selected state.
      // Returns the {x, y} viewport center of the highlighted item so
      // the orchestrator can animate the cursor to it.
      showDropdown(rect, options, highlightValue) {
        const ITEM_BUDGET = 7;
        const ITEM_HEIGHT = 32; // padding 7+7 + line-height 18 ≈ 32

        if (window.__demopilotDropdown) {
          window.__demopilotDropdown.remove();
        }
        const dd = document.createElement("div");
        dd.className = "dropdown";

        const idx = options.findIndex(function (o) { return o.value === highlightValue; });
        const safeIdx = idx >= 0 ? idx : 0;
        // Center the visible window on the highlighted option.
        let start = Math.max(0, safeIdx - Math.floor(ITEM_BUDGET / 2));
        let end = Math.min(options.length, start + ITEM_BUDGET);
        if (end - start < ITEM_BUDGET) start = Math.max(0, end - ITEM_BUDGET);

        const showStartEllipsis = start > 0;
        const showEndEllipsis = end < options.length;

        if (showStartEllipsis) {
          const e = document.createElement("div");
          e.className = "ellipsis";
          e.textContent = "↑ " + start + " more";
          dd.appendChild(e);
        }

        let highlightedItem = null;
        for (let i = start; i < end; i++) {
          const opt = options[i];
          const item = document.createElement("div");
          item.className = "item" + (opt.value === highlightValue ? " highlight" : "");
          item.textContent = opt.text;
          dd.appendChild(item);
          if (opt.value === highlightValue) highlightedItem = item;
        }

        if (showEndEllipsis) {
          const e = document.createElement("div");
          e.className = "ellipsis";
          e.textContent = "↓ " + (options.length - end) + " more";
          dd.appendChild(e);
        }

        // Position below the select, matching its width.
        dd.style.left = rect.x + "px";
        dd.style.top = (rect.y + rect.height + 4) + "px";
        dd.style.minWidth = rect.width + "px";

        root.appendChild(dd);
        window.__demopilotDropdown = dd;

        // Force a layout flush before applying .show so the transition
        // animates from initial to shown state.
        // eslint-disable-next-line no-unused-expressions
        dd.offsetHeight;
        dd.classList.add("show");

        // Compute the highlighted item's center.
        if (highlightedItem) {
          const itemRect = highlightedItem.getBoundingClientRect();
          return {
            x: Math.round(itemRect.left + itemRect.width / 2),
            y: Math.round(itemRect.top + itemRect.height / 2),
          };
        }
        return null;
      },
      hideDropdown() {
        const dd = window.__demopilotDropdown;
        if (!dd) return;
        dd.classList.remove("show");
        setTimeout(function () {
          if (dd && dd.parentNode) dd.remove();
          if (window.__demopilotDropdown === dd) {
            window.__demopilotDropdown = null;
          }
        }, 160);
      },

      // Render a faux macOS file picker. Returns viewport coordinates of:
      //   - filePos: the highlighted file row's center
      //   - openPos: the "Open" button's center
      // Plus the elements themselves for state-flip later (highlight on
      // file click, enable Open button).
      showFilePicker(opts) {
        if (window.__demopilotFilePicker) {
          window.__demopilotFilePicker.backdrop.remove();
          window.__demopilotFilePicker.dialog.remove();
        }

        const folder = opts.folder || "Documents";
        const filename = opts.filename;
        const filenames = (opts.decoys && opts.decoys.length > 0)
          ? opts.decoys.slice()
          : ["report.pdf", "notes.md", "screenshot.png", "ideas.txt"];
        // Insert the target filename in a non-edge position.
        const insertAt = Math.min(2, filenames.length);
        filenames.splice(insertAt, 0, filename);

        const SIDEBAR_ITEMS = [
          { name: "Recents", icon: "M8 1 V8 L11 11 M8 1 a7 7 0 1 1 -7 7 a7 7 0 0 1 7 -7" },
          { name: "Documents", icon: "M3 1 H10 L13 4 V14 H3 Z M10 1 V4 H13" },
          { name: "Desktop", icon: "M1 2 H15 V11 H1 Z M5 14 H11" },
          { name: "Downloads", icon: "M8 2 V11 M4 8 L8 12 L12 8 M3 14 H13" },
          { name: "Applications", icon: "M2 2 H6 V6 H2 Z M9 2 H13 V6 H9 Z M2 9 H6 V13 H2 Z M9 9 H13 V13 H9 Z" },
        ];

        const FILE_ICON_SVG = '<svg viewBox="0 0 18 22" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 2 H11 L16 7 V20 H2 Z M11 2 V7 H16"/></svg>';

        const backdrop = document.createElement("div");
        backdrop.className = "filepicker-backdrop";

        const dialog = document.createElement("div");
        dialog.className = "filepicker";
        dialog.innerHTML = \`
          <div class="filepicker-titlebar">
            <div class="traffic">
              <div class="dot red"></div>
              <div class="dot yellow"></div>
              <div class="dot green"></div>
            </div>
            <div class="title">Choose File</div>
            <div style="width:42px"></div>
          </div>
          <div class="filepicker-body">
            <div class="filepicker-sidebar">
              <div class="sb-section">Favorites</div>
              \${SIDEBAR_ITEMS.map(function (it) {
                return '<div class="sb-item' + (it.name === folder ? ' active' : '') + '">' +
                  '<svg viewBox="0 0 16 16">' +
                  '<path d="' + it.icon + '" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/>' +
                  '</svg>' +
                  '<span>' + it.name + '</span>' +
                  '</div>';
              }).join("")}
            </div>
            <div class="filepicker-list">
              \${filenames.map(function (n) {
                const isTarget = n === filename;
                return '<div class="row' + (isTarget ? ' target' : '') + '">' +
                  '<div class="icon">' + FILE_ICON_SVG + '</div>' +
                  '<div class="name">' + n + '</div>' +
                  '<div class="meta">' + (isTarget ? "Today" : ["Yesterday", "Last week", "Last month", "Apr 7"][Math.floor(Math.random() * 4)]) + '</div>' +
                  '</div>';
              }).join("")}
            </div>
          </div>
          <div class="filepicker-footer">
            <button class="btn cancel">Cancel</button>
            <button class="btn primary disabled open">Open</button>
          </div>
        \`;

        root.appendChild(backdrop);
        root.appendChild(dialog);

        // Force layout, then transition.
        // eslint-disable-next-line no-unused-expressions
        dialog.offsetHeight;
        backdrop.classList.add("show");
        dialog.classList.add("show");

        const targetRow = dialog.querySelector(".row.target");
        const openBtn = dialog.querySelector(".btn.open");

        window.__demopilotFilePicker = {
          backdrop: backdrop,
          dialog: dialog,
          targetRow: targetRow,
          openBtn: openBtn,
        };

        const targetRect = targetRow.getBoundingClientRect();
        const openRect = openBtn.getBoundingClientRect();
        return {
          filePos: {
            x: Math.round(targetRect.left + targetRect.width / 2),
            y: Math.round(targetRect.top + targetRect.height / 2),
          },
          openPos: {
            x: Math.round(openRect.left + openRect.width / 2),
            y: Math.round(openRect.top + openRect.height / 2),
          },
        };
      },
      // Switch the picker to "file selected" state: highlight the row,
      // un-disable the Open button. Visual state only.
      filePickerSelectFile() {
        const fp = window.__demopilotFilePicker;
        if (!fp) return;
        fp.targetRow.classList.add("highlight");
        fp.openBtn.classList.remove("disabled");
      },
      hideFilePicker() {
        const fp = window.__demopilotFilePicker;
        if (!fp) return;
        fp.dialog.classList.remove("show");
        fp.backdrop.classList.remove("show");
        setTimeout(function () {
          if (fp.dialog && fp.dialog.parentNode) fp.dialog.remove();
          if (fp.backdrop && fp.backdrop.parentNode) fp.backdrop.remove();
          if (window.__demopilotFilePicker === fp) {
            window.__demopilotFilePicker = null;
          }
        }, 220);
      },
    };
  }
})();
`.trim();
}

class CinematographerImpl implements Cinematographer {
  private readonly config: Required<CinematographerConfig>;
  private readonly script: string;
  private timeline: ActionTiming[] = [];
  private epochMs: number | null = null;

  constructor(config: CinematographerConfig) {
    this.config = { ...DEFAULTS, ...config };
    this.script = buildCursorInjectorScript(this.config);
  }

  async install(context: BrowserContext): Promise<void> {
    // Context-level init script applies to every page (current + future) in
    // the context, including pages opened via window.open or link clicks.
    // Runs before any page script on every navigation, so the cursor
    // reappears after history.pushState, full reloads, etc.
    await context.addInitScript({ content: this.script });
    this.epochMs = Date.now();
  }

  resetTimeline(): void {
    this.timeline = [];
    this.epochMs = Date.now();
  }

  getTimeline(): ReadonlyArray<ActionTiming> {
    return this.timeline;
  }

  async perform(page: Page, action: Action): Promise<ActionTiming> {
    if (this.epochMs === null) {
      throw new Error("Cinematographer.install() must be called before perform()");
    }
    const startMs = Date.now() - this.epochMs;

    try {
      switch (action.action) {
        case "click":
          await this.performClick(page, action.selector);
          break;
        case "type":
          await this.performType(page, action.selector, action.value);
          break;
        case "scroll":
          await this.performScroll(page, action.direction, action.amount);
          break;
        case "hover":
          await this.performHover(page, action.selector);
          break;
        case "navigate":
          await this.performNavigate(page, action.url);
          break;
        case "wait":
          await page.waitForTimeout(action.ms);
          break;
        case "select":
          await this.performSelect(page, action.selector, action.value);
          break;
        case "key":
          await this.performKey(page, action.key, action.selector);
          break;
        case "upload":
          await this.performUpload(page, action.selector, action.path);
          break;
        case "done":
          // No-op; signals end of demo.
          break;
      }

      const timing: ActionTiming = {
        action,
        startMs,
        endMs: Date.now() - this.epochMs,
        success: true,
      };
      this.timeline.push(timing);
      return timing;
    } catch (err) {
      const timing: ActionTiming = {
        action,
        startMs,
        endMs: Date.now() - this.epochMs,
        success: false,
      };
      this.timeline.push(timing);
      throw err;
    }
  }

  private async performClick(page: Page, selector: string): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);

    // Trigger ripple at the target. Read its center one more time in case
    // the page shifted between animateTo and now.
    const box = await locator.boundingBox();
    if (box) {
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      await page.evaluate(
        ({ x, y }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: { ripple(x: number, y: number): void };
          };
          w.__demopilotCursor.ripple(x, y);
        },
        { x, y },
      );
    }

    await locator.click({ timeout: 5000 });
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performNavigate(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    // Cursor survives via addInitScript reinjection. Brief pause for first paint.
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performType(
    page: Page,
    selector: string,
    value: string,
  ): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);

    // Click the field first so it has focus.
    await locator.click({ timeout: 5000 });
    await page.waitForTimeout(150);

    // page.type emits real key events with delay between chars — looks
    // human-paced in the recording. ~50ms per char is a comfortable speed.
    await locator.pressSequentially(value, { delay: 50 });

    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performHover(page: Page, selector: string): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);
    await locator.hover({ timeout: 5000 });
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performSelect(
    page: Page,
    selector: string,
    value: string,
  ): Promise<void> {
    const locator = await this.locateAndAnimateTo(page, selector);

    // Click ripple on the select to signal the "open" event.
    const selectBox = await locator.boundingBox();
    if (selectBox) {
      const sx = Math.round(selectBox.x + selectBox.width / 2);
      const sy = Math.round(selectBox.y + selectBox.height / 2);
      await page.evaluate(
        ({ x, y }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: { ripple(x: number, y: number): void };
          };
          w.__demopilotCursor.ripple(x, y);
        },
        { x: sx, y: sy },
      );
    }

    // Pull all <option> entries from the real select.
    const options = await locator.evaluate((el) => {
      const sel = el as HTMLSelectElement;
      return Array.from(sel.options).map((o) => ({
        value: o.value,
        text: o.text,
      }));
    });

    // Show the faux dropdown overlay below the select. It returns the
    // viewport coordinates of the highlighted option so we can animate
    // the cursor down to it.
    const optionPos = (await page.evaluate(
      ({ rect, options, highlightValue }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: {
            showDropdown(
              rect: { x: number; y: number; width: number; height: number },
              options: ReadonlyArray<{ value: string; text: string }>,
              highlightValue: string,
            ): { x: number; y: number } | null;
          };
        };
        return w.__demopilotCursor.showDropdown(rect, options, highlightValue);
      },
      {
        rect: selectBox ?? { x: 0, y: 0, width: 0, height: 0 },
        options,
        highlightValue: value,
      },
    )) as { x: number; y: number } | null;

    // Beat 1: hold the dropdown open so the viewer can read the choices.
    await page.waitForTimeout(this.config.dropdownOpenMs);

    // Beat 2: cursor travels down to the chosen option.
    if (optionPos) {
      await page.evaluate(
        ({ x, y, ms }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: { animateTo(x: number, y: number, ms: number): void };
          };
          w.__demopilotCursor.animateTo(x, y, ms);
        },
        {
          x: optionPos.x,
          y: optionPos.y,
          ms: this.config.cursorAnimationMs,
        },
      );
      await page.waitForTimeout(this.config.cursorAnimationMs);
      // Click ripple on the option, on the highlighted row.
      await page.evaluate(
        ({ x, y }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: { ripple(x: number, y: number): void };
          };
          w.__demopilotCursor.ripple(x, y);
        },
        { x: optionPos.x, y: optionPos.y },
      );
    }

    // Beat 3: linger on the picked option so the viewer registers it,
    // THEN close the dropdown and commit the value.
    await page.waitForTimeout(this.config.dropdownPickMs);

    await page.evaluate(() => {
      const w = globalThis as unknown as {
        __demopilotCursor: { hideDropdown(): void };
      };
      w.__demopilotCursor.hideDropdown();
    });

    // Now actually commit the value to the underlying <select>. The
    // page-side change event fires here.
    await locator.selectOption(value, { timeout: 5000 });
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performKey(
    page: Page,
    key: string,
    selector?: string,
  ): Promise<void> {
    if (selector) {
      const locator = await this.locateAndAnimateTo(page, selector);
      await locator.focus();
    }
    await page.waitForTimeout(150);
    await page.keyboard.press(key);
    await page.waitForTimeout(this.config.postActionMs);
  }

  private async performScroll(
    page: Page,
    direction: "up" | "down" | "left" | "right",
    amount: number,
  ): Promise<void> {
    // Three things make a scroll legible in a recorded demo:
    //   1. Cursor PARKS in a natural scrolling-hand position before the
    //      scroll. If it's still hovering over the last button it
    //      clicked, viewers don't read it as "now scrolling".
    //   2. A "Scroll ↓" pill near the cursor — explicitly tells the
    //      viewer what's happening (the cursor itself doesn't move
    //      during scroll, so without this it just looks like the page
    //      moves on its own).
    //   3. The scroll itself is animated frame-by-frame in JS so it's
    //      visibly smooth even when the page disables CSS smooth-scroll
    //      or behavior:smooth is overridden by some libraries.

    // 1. Animate cursor to a comfortable "scroll-wheel hand" spot.
    //    Mid-right of viewport — that's where a real user's hand would
    //    rest on a trackpad / scroll wheel. Read viewport from the page.
    const viewport = await page.evaluate(() => {
      const w = globalThis as unknown as { innerWidth: number; innerHeight: number };
      return { width: w.innerWidth, height: w.innerHeight };
    });
    const targetX = Math.round(viewport.width * 0.55);
    const targetY = Math.round(viewport.height * 0.5);
    await this.animateCursorTo(page, targetX, targetY);

    // 2. Show the scroll hint pill.
    await page.evaluate((dir) => {
      const w = globalThis as unknown as {
        __demopilotCursor: { showScrollHint(direction: string): void };
      };
      w.__demopilotCursor.showScrollHint(dir);
    }, direction);

    // Brief pause so the hint registers visually before the page moves.
    await page.waitForTimeout(220);

    // 3. Frame-paced scroll. ~24 steps over ~600ms feels like a real
    //    trackpad scroll — too few steps look choppy, too many look
    //    like the page is dragging. Cap at 32 for very large amounts.
    const dx = direction === "right" ? amount : direction === "left" ? -amount : 0;
    const dy = direction === "down"  ? amount : direction === "up"   ? -amount : 0;
    const steps = Math.min(32, Math.max(12, Math.round(amount / 12)));
    const stepDurationMs = 25;

    await page.evaluate(
      async ({ dx, dy, steps, stepMs }) => {
        const w = globalThis as unknown as {
          scrollBy(x: number, y: number): void;
        };
        const stepX = dx / steps;
        const stepY = dy / steps;
        for (let i = 0; i < steps; i++) {
          w.scrollBy(stepX, stepY);
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, stepMs));
        }
      },
      { dx, dy, steps, stepMs: stepDurationMs },
    );

    // 4. Hide the hint, brief settle for content/layout to relax.
    await page.evaluate(() => {
      const w = globalThis as unknown as {
        __demopilotCursor: { hideScrollHint(): void };
      };
      w.__demopilotCursor.hideScrollHint();
    });
    await page.waitForTimeout(this.config.postActionMs);
  }

  /**
   * Bare cursor animation helper. Used by performScroll where there's
   * no selector to animate to — just a coordinate. Mirrors the wait-
   * for-animation behavior of locateAndAnimateTo without the selector
   * resolution / scrollIntoView dance.
   */
  private async animateCursorTo(
    page: Page,
    x: number,
    y: number,
  ): Promise<void> {
    await page.evaluate(
      ({ x, y, ms }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: { animateTo(x: number, y: number, ms: number): void };
        };
        w.__demopilotCursor.animateTo(x, y, ms);
      },
      { x, y, ms: this.config.cursorAnimationMs },
    );
    await page.waitForTimeout(this.config.cursorAnimationMs);
  }

  /**
   * Resolve a selector, scroll into view if needed, animate the cursor to
   * its center, and wait for the cursor animation + dwell. Returns the
   * locator so the caller can issue the actual interaction.
   */
  private async locateAndAnimateTo(
    page: Page,
    selector: string,
  ): Promise<import("playwright").Locator> {
    const locator = page.locator(selector).first();

    try {
      await locator.waitFor({
        state: "visible",
        timeout: this.config.selectorTimeoutMs,
      });
    } catch {
      throw Errors.selectorNotFound(selector, this.timeline.length);
    }

    // Scroll the target into the comfortable middle band of the viewport
    // — but ONLY if it's actually outside that band. Re-centering an
    // already-centered element causes a visible page-content shift on
    // every action ("flash" in user feedback). The middle 60% of the
    // viewport is good-enough framing; we only scroll when the target
    // is outside it.
    const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
    const initialBox = await locator.boundingBox();
    if (initialBox) {
      const elemCenterY = initialBox.y + initialBox.height / 2;
      const lowerBound = viewport.height * 0.2;
      const upperBound = viewport.height * 0.8;
      const inViewport =
        initialBox.y >= 0 && initialBox.y + initialBox.height <= viewport.height;
      const inMiddleBand =
        inViewport && elemCenterY >= lowerBound && elemCenterY <= upperBound;
      if (!inMiddleBand) {
        await locator
          .evaluate((el) => {
            (el as HTMLElement).scrollIntoView({
              block: "center",
              inline: "center",
              behavior: "smooth",
            });
          })
          .catch(() => {});
        // Wait for smooth scroll to settle. Page-driven smooth scroll
        // typically completes in ~400ms; padding to 500ms catches
        // slower cases.
        await page.waitForTimeout(500);
      }
    }

    const box = await locator.boundingBox();
    if (!box) throw Errors.selectorNotFound(selector, this.timeline.length);

    const targetX = Math.round(box.x + box.width / 2);
    const targetY = Math.round(box.y + box.height / 2);

    await page.evaluate(
      ({ x, y, ms }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: { animateTo(x: number, y: number, ms: number): void };
        };
        w.__demopilotCursor.animateTo(x, y, ms);
      },
      { x: targetX, y: targetY, ms: this.config.cursorAnimationMs },
    );

    await page.waitForTimeout(
      this.config.cursorAnimationMs + this.config.dwellMs,
    );

    return locator;
  }

  /**
   * Flash the faux download notification at the bottom-left of the viewport.
   * Called by the orchestrator when a Page download event fires.
   */
  async showDownload(page: Page, filename: string): Promise<void> {
    await page
      .evaluate((name) => {
        const w = globalThis as unknown as {
          __demopilotCursor?: { showDownload(name: string): void };
        };
        w.__demopilotCursor?.showDownload(name);
      }, filename)
      .catch(() => {});
  }

  /**
   * Flash the faux upload notification (mirror of showDownload). The
   * cinematographer calls this from performUpload right after the file
   * commits via setInputFiles.
   */
  async showUpload(page: Page, filename: string): Promise<void> {
    await page
      .evaluate((name) => {
        const w = globalThis as unknown as {
          __demopilotCursor?: { showUpload(name: string): void };
        };
        w.__demopilotCursor?.showUpload(name);
      }, filename)
      .catch(() => {});
  }

  /**
   * Upload a file via Playwright's setInputFiles, bypassing the native
   * OS file picker entirely. The cursor animates to the visible click
   * target the user provided (drop zone, "Choose file" button, etc.),
   * a click ripple plays, then the file commits and a faux "Uploaded
   * filename" toast flashes at the bottom-left.
   */
  private async performUpload(
    page: Page,
    selector: string,
    filePath: string,
  ): Promise<void> {
    // Resolve the selector. The user-provided element is what we animate
    // the cursor to. The actual file input may be the same element, a
    // descendant, or sometimes a sibling — we try in that order.
    const userLocator = page.locator(selector).first();
    await userLocator
      .waitFor({
        state: "attached",
        timeout: this.config.selectorTimeoutMs,
      })
      .catch(() => {
        throw Errors.selectorNotFound(selector, this.timeline.length);
      });

    // Decide the file input locator.
    const isFileInput = await userLocator
      .evaluate(
        (el) =>
          el instanceof HTMLInputElement && el.type.toLowerCase() === "file",
      )
      .catch(() => false);

    let inputLocator;
    if (isFileInput) {
      inputLocator = userLocator;
    } else {
      // Look for descendant input[type=file] first.
      const descendant = userLocator.locator('input[type="file"]').first();
      const hasDescendant = (await descendant.count()) > 0;
      if (hasDescendant) {
        inputLocator = descendant;
      } else {
        // Fallback: find a file input anywhere on the page.
        inputLocator = page.locator('input[type="file"]').first();
        const exists = (await inputLocator.count()) > 0;
        if (!exists) {
          throw Errors.selectorNotFound(
            "input[type=\"file\"] near " + selector,
            this.timeline.length,
          );
        }
      }
    }

    // Pick a visible cursor anchor. If the user's selector resolves to
    // a hidden element (common: <input type=file class=hidden>), walk up
    // to find a visible ancestor.
    const userVisible = await userLocator
      .evaluate((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        const cs = getComputedStyle(el as HTMLElement);
        return (
          r.width > 0 &&
          r.height > 0 &&
          cs.display !== "none" &&
          cs.visibility !== "hidden"
        );
      })
      .catch(() => false);

    let cursorAnchor;
    if (userVisible) {
      cursorAnchor = userLocator;
    } else {
      // Walk up to the closest visible ancestor.
      cursorAnchor = userLocator
        .locator(
          'xpath=ancestor::*[self::label or self::button or self::div][1]',
        )
        .first();
      const found = (await cursorAnchor.count()) > 0;
      if (!found) cursorAnchor = userLocator.locator("xpath=..").first();
    }

    // Re-derive a selector for cursorAnchor that locateAndAnimateTo can
    // re-resolve. Easiest: use a one-shot synthesized locator by passing
    // a new internal call path. Inline the animation here so we don't
    // need to round-trip through string selectors.
    const anchorBox = await cursorAnchor.boundingBox().catch(() => null);
    if (anchorBox) {
      const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
      const cy = anchorBox.y + anchorBox.height / 2;
      const inMiddle =
        cy >= viewport.height * 0.2 && cy <= viewport.height * 0.8;
      if (!inMiddle) {
        await cursorAnchor
          .evaluate((el) =>
            (el as HTMLElement).scrollIntoView({
              block: "center",
              behavior: "smooth",
            }),
          )
          .catch(() => {});
        await page.waitForTimeout(500);
      }
      const refreshedBox =
        (await cursorAnchor.boundingBox().catch(() => null)) ?? anchorBox;
      const targetX = Math.round(refreshedBox.x + refreshedBox.width / 2);
      const targetY = Math.round(refreshedBox.y + refreshedBox.height / 2);

      await page.evaluate(
        ({ x, y, ms }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: {
              animateTo(x: number, y: number, ms: number): void;
            };
          };
          w.__demopilotCursor.animateTo(x, y, ms);
        },
        { x: targetX, y: targetY, ms: this.config.cursorAnimationMs },
      );
      await page.waitForTimeout(
        this.config.cursorAnimationMs + this.config.dwellMs,
      );

      // Click ripple at the upload target.
      await page.evaluate(
        ({ x, y }) => {
          const w = globalThis as unknown as {
            __demopilotCursor: { ripple(x: number, y: number): void };
          };
          w.__demopilotCursor.ripple(x, y);
        },
        { x: targetX, y: targetY },
      );
    }

    // Beat: brief pause after the click ripple so the viewer reads the
    // click before the file picker animates in.
    await page.waitForTimeout(220);

    // === Faux macOS file picker ===
    //
    // The native OS file dialog is invisible to Playwright's recordVideo
    // and uncontrollable from JS — it's an OS-level window, not part of
    // the browser. Instead we render a faux macOS file picker in the
    // shadow DOM and animate the cursor through it. setInputFiles fires
    // AFTER the picker dismisses, so the page sees a normal change event.
    //
    // Path → folder + filename:
    const lastSlash = filePath.lastIndexOf("/");
    const filename = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
    const parentPath = lastSlash >= 0 ? filePath.slice(0, lastSlash) : "";
    // Best-effort folder-name detection for the sidebar highlight.
    let folder = "Documents";
    if (parentPath.endsWith("/Desktop")) folder = "Desktop";
    else if (parentPath.endsWith("/Downloads")) folder = "Downloads";
    else if (parentPath.endsWith("/Documents")) folder = "Documents";
    else if (parentPath.includes("/Applications")) folder = "Applications";

    // Decoy filenames so the picker looks lived-in — not just one row.
    const DECOYS = [
      "report.pdf",
      "design-notes.md",
      "screenshot.png",
      "project-brief.docx",
    ];

    const positions = (await page.evaluate(
      ({ filename, folder, decoys }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: {
            showFilePicker(opts: {
              filename: string;
              folder: string;
              decoys: string[];
            }): { filePos: { x: number; y: number }; openPos: { x: number; y: number } };
          };
        };
        return w.__demopilotCursor.showFilePicker({ filename, folder, decoys });
      },
      { filename, folder, decoys: DECOYS },
    )) as {
      filePos: { x: number; y: number };
      openPos: { x: number; y: number };
    };

    // Beat 1: picker is open, hold so it visibly "lands" before the
    // cursor starts traveling.
    await page.waitForTimeout(this.config.filePickerOpenMs);

    // Beat 2: cursor travels to the target file row.
    await page.evaluate(
      ({ x, y, ms }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: { animateTo(x: number, y: number, ms: number): void };
        };
        w.__demopilotCursor.animateTo(x, y, ms);
      },
      {
        x: positions.filePos.x,
        y: positions.filePos.y,
        ms: this.config.cursorAnimationMs,
      },
    );
    await page.waitForTimeout(this.config.cursorAnimationMs);

    // Click ripple on the file row.
    await page.evaluate(
      ({ x, y }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: {
            ripple(x: number, y: number): void;
            filePickerSelectFile(): void;
          };
        };
        w.__demopilotCursor.ripple(x, y);
        // Flip the picker's state: row highlights, Open enables.
        w.__demopilotCursor.filePickerSelectFile();
      },
      { x: positions.filePos.x, y: positions.filePos.y },
    );

    // Beat 3: linger on the selected file so the highlight registers.
    await page.waitForTimeout(450);

    // Beat 4: cursor travels to the Open button.
    await page.evaluate(
      ({ x, y, ms }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: { animateTo(x: number, y: number, ms: number): void };
        };
        w.__demopilotCursor.animateTo(x, y, ms);
      },
      {
        x: positions.openPos.x,
        y: positions.openPos.y,
        ms: this.config.cursorAnimationMs,
      },
    );
    await page.waitForTimeout(this.config.cursorAnimationMs);

    // Click ripple on the Open button.
    await page.evaluate(
      ({ x, y }) => {
        const w = globalThis as unknown as {
          __demopilotCursor: { ripple(x: number, y: number): void };
        };
        w.__demopilotCursor.ripple(x, y);
      },
      { x: positions.openPos.x, y: positions.openPos.y },
    );

    // Brief beat before the picker dismisses.
    await page.waitForTimeout(280);

    // Hide the picker.
    await page.evaluate(() => {
      const w = globalThis as unknown as {
        __demopilotCursor: { hideFilePicker(): void };
      };
      w.__demopilotCursor.hideFilePicker();
    });

    // Wait for the dismissal transition (220ms in CSS) before the file
    // commits — keeps the visual order intact.
    await page.waitForTimeout(260);

    // === Now actually commit the file ===
    await inputLocator.setInputFiles(filePath);

    // Show the bottom-left upload toast.
    await this.showUpload(page, filename);

    // Post-action pause so the page has time to react.
    await page.waitForTimeout(this.config.postActionMs);
  }
}

export function createCinematographer(
  config: CinematographerConfig = {},
): Cinematographer {
  return new CinematographerImpl(config);
}

// DemoPilot content script — injected into every page (and every frame)
// per manifest's all_frames: true (eng review 5F).
//
// Responsibilities:
//   1. Listen for user actions (click, input, change) when recording is on
//   2. Resolve the most stable selector for the target element
//        priority: text= > [data-testid] > [aria-label] > finder CSS
//   3. Detect password inputs and replace value with {{PASSWORD}}
//   4. Hook the History API (pushState/popstate) for SPA navigation (5C)
//   5. Detect off-domain navigation and signal an error (1D)
//   6. Send each captured Step to the service worker via chrome.runtime
//
// Selector resolution traverses composedPath() to pierce shadow roots (5F).
// URL scrubbing is performed in shared/scrubUrl before sending to background (1B).

import { finder } from "@medv/finder";
import { scrubUrl } from "demopilot-shared";

interface CapturedStepBase {
  capturedAt: number;
  pageUrl: string;
}

type CapturedStep =
  | (CapturedStepBase & {
      action: "click";
      selector: string;
      caption?: string;
    })
  | (CapturedStepBase & {
      action: "type";
      selector: string;
      value: string;
      caption?: string;
    })
  | (CapturedStepBase & {
      action: "select";
      selector: string;
      value: string;
      caption?: string;
    })
  | (CapturedStepBase & {
      action: "scroll";
      direction: "up" | "down" | "left" | "right";
      amount: number;
      caption?: string;
    })
  | (CapturedStepBase & {
      action: "goto";
      url: string;
      caption?: string;
    });

type RecorderMessageFromBg =
  | { type: "RECORDING_STATE"; isRecording: boolean; baseUrl: string | null };

let isRecording = false;
let baseUrl: string | null = null;

// Send a captured step to the service worker. Best-effort — content scripts
// may outlive the background due to Chrome's sleep cycle; sendMessage will
// wake it.
function send(step: CapturedStep): void {
  void chrome.runtime
    .sendMessage({ type: "STEP", step })
    .catch(() => {
      // Background may be terminated mid-send; retry once after a tick.
      setTimeout(() => {
        void chrome.runtime.sendMessage({ type: "STEP", step }).catch(() => {});
      }, 50);
    });
}

function notifyOffDomain(targetUrl: string): void {
  void chrome.runtime
    .sendMessage({ type: "OFF_DOMAIN_NAV", targetUrl, baseUrl })
    .catch(() => {});
}

// ── Selector resolution ────────────────────────────────────────────────────

function visibleText(el: Element): string | null {
  const text = (el as HTMLElement).innerText?.trim();
  if (!text || text.length > 60) return null;
  return text;
}

function isUniqueByText(text: string, root: Document | ShadowRoot): boolean {
  let count = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let node: Node | null = walker.currentNode;
  while ((node = walker.nextNode())) {
    const el = node as HTMLElement;
    if (el.innerText?.trim() === text) {
      count++;
      if (count > 1) return false;
    }
  }
  return count === 1;
}

/**
 * Walk composedPath() to find the most actionable target — pierces Shadow
 * DOM (eng review 5F). Returns the deepest Element that received the event.
 */
function resolveTarget(event: Event): Element | null {
  const path = event.composedPath();
  for (const node of path) {
    if (node instanceof Element) return node;
  }
  return null;
}

/**
 * Resolve the best selector for an element, in priority order.
 * Eng review decision: text= > [data-testid] > [aria-label] > shortest CSS.
 */
function resolveSelector(el: Element): string {
  // 1. text= when the visible text is short and unique on the page
  const text = visibleText(el);
  if (text && isUniqueByText(text, document)) {
    return `text=${text}`;
  }

  // 2. data-testid
  const testid = el.getAttribute("data-testid");
  if (testid) return `[data-testid="${cssEscape(testid)}"]`;

  // 3. aria-label
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel) return `[aria-label="${cssEscape(ariaLabel)}"]`;

  // 4. finder fallback — shortest unique CSS
  try {
    return finder(el as HTMLElement);
  } catch {
    return el.tagName.toLowerCase();
  }
}

function cssEscape(value: string): string {
  return value.replace(/(["\\])/g, "\\$1");
}

// ── Event handlers ─────────────────────────────────────────────────────────

function isPasswordField(el: Element): boolean {
  return (
    el instanceof HTMLInputElement &&
    el.type.toLowerCase() === "password"
  );
}

function handleClick(event: MouseEvent): void {
  if (!isRecording) return;
  const target = resolveTarget(event);
  if (!target) return;
  send({
    action: "click",
    selector: resolveSelector(target),
    pageUrl: scrubUrl(location.href),
    capturedAt: Date.now(),
  });
}

// Debounce typing — capture the final value when focus leaves the field
// or the user presses Enter, not every keystroke.
const typingFinalValue = new WeakMap<Element, string>();

function handleInput(event: Event): void {
  if (!isRecording) return;
  const target = resolveTarget(event);
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
    return;
  }
  const value = isPasswordField(target) ? "{{PASSWORD}}" : target.value;
  typingFinalValue.set(target, value);
}

function handleChange(event: Event): void {
  if (!isRecording) return;
  const target = resolveTarget(event);
  if (!target) return;

  if (target instanceof HTMLSelectElement) {
    send({
      action: "select",
      selector: resolveSelector(target),
      value: target.value,
      pageUrl: scrubUrl(location.href),
      capturedAt: Date.now(),
    });
    return;
  }

  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    const value =
      typingFinalValue.get(target) ??
      (isPasswordField(target) ? "{{PASSWORD}}" : target.value);
    typingFinalValue.delete(target);
    send({
      action: "type",
      selector: resolveSelector(target),
      value,
      pageUrl: scrubUrl(location.href),
      capturedAt: Date.now(),
    });
  }
}

// ── Navigation hooks ───────────────────────────────────────────────────────

function emitGoto(url: string): void {
  if (!isRecording) return;
  if (baseUrl && new URL(url).origin !== new URL(baseUrl).origin) {
    notifyOffDomain(url);
    return;
  }
  send({
    action: "goto",
    url: scrubUrl(url),
    pageUrl: scrubUrl(location.href),
    capturedAt: Date.now(),
  });
}

function hookHistoryApi(): void {
  // SPA navigation: pushState / replaceState don't fire popstate. Hook them
  // so we capture every route change. Eng review 5C.
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function (
    ...args: Parameters<typeof history.pushState>
  ): void {
    const ret = origPush.apply(this, args);
    queueMicrotask(() => emitGoto(location.href));
    return ret;
  };
  history.replaceState = function (
    ...args: Parameters<typeof history.replaceState>
  ): void {
    const ret = origReplace.apply(this, args);
    queueMicrotask(() => emitGoto(location.href));
    return ret;
  };
  window.addEventListener("popstate", () => emitGoto(location.href));
  window.addEventListener("hashchange", () => emitGoto(location.href));
}

// ── Boot ───────────────────────────────────────────────────────────────────

function attachListeners(): void {
  // Use capture phase + once-per-page binding so we still see events that
  // are stopPropagation()'d by the page.
  document.addEventListener("click", handleClick, { capture: true });
  document.addEventListener("input", handleInput, { capture: true });
  document.addEventListener("change", handleChange, { capture: true });
  hookHistoryApi();
}

chrome.runtime.onMessage.addListener((msg: RecorderMessageFromBg) => {
  if (msg.type === "RECORDING_STATE") {
    isRecording = msg.isRecording;
    baseUrl = msg.baseUrl;
  }
});

// On load, ask the background for current state. If the background is asleep,
// it'll wake up and reply.
chrome.runtime
  .sendMessage({ type: "GET_STATE" })
  .then((reply: { isRecording: boolean; baseUrl: string | null } | undefined) => {
    if (reply) {
      isRecording = reply.isRecording;
      baseUrl = reply.baseUrl;
    }
  })
  .catch(() => {
    // Background unreachable; default to not recording.
  });

attachListeners();

console.log("[demopilot] content script ready on", location.href);

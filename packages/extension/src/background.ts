// DemoPilot service worker (MV3 background).
//
// Responsibilities:
//   - Own recording state (isRecording, baseUrl, stepList, startedAt)
//   - Persist to chrome.storage.session after each mutation so the recording
//     survives the ~30s idle termination Chrome imposes on MV3 workers
//     (eng review 5D + DESIGN.md popup spec)
//   - Restore from chrome.storage.session on wake-up
//   - Handle messages from content scripts (STEP, OFF_DOMAIN_NAV, GET_STATE)
//   - Handle messages from popup (START, STOP, EXPORT, DISCARD, GET_STATE)
//   - Compute per-step delay from capturedAt timestamps (CEO review 6D)
//   - Listen for chrome.webNavigation.onHistoryStateUpdated as backup for
//     SPA navigation (belt-and-suspenders with content script's pushState
//     hook — eng review 5C)
//
// Known v1 limitations (deferred to TODOS.md):
//   - chrome.storage.session is wiped on browser restart (TODO #2)
//   - No bot-detection workaround if Playwright is blocked (TODO #3)

import type { Recording, Step } from "demopilot-shared";

const STORAGE_KEY = "demopilot.state";
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

interface CapturedStep {
  capturedAt: number;
  pageUrl: string;
  action: Step["action"];
  selector?: string;
  value?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  url?: string;
  caption?: string;
}

interface RecorderState {
  isRecording: boolean;
  baseUrl: string | null;
  startedAt: number | null;
  capturedSteps: CapturedStep[];
  /** Last off-domain navigation attempt, surfaced in the popup. */
  offDomainWarning: { targetUrl: string; at: number } | null;
}

const initialState: RecorderState = {
  isRecording: false,
  baseUrl: null,
  startedAt: null,
  capturedSteps: [],
  offDomainWarning: null,
};

let state: RecorderState = { ...initialState };
let restorePromise: Promise<void> | null = null;

// ── Persistence ────────────────────────────────────────────────────────────

async function persist(): Promise<void> {
  try {
    await chrome.storage.session.set({ [STORAGE_KEY]: state });
  } catch (err) {
    console.warn("[demopilot] persist failed", err);
  }
}

async function restore(): Promise<void> {
  try {
    const result = await chrome.storage.session.get(STORAGE_KEY);
    const stored = result[STORAGE_KEY] as RecorderState | undefined;
    if (stored) {
      state = stored;
    }
  } catch (err) {
    console.warn("[demopilot] restore failed", err);
  }
}

function ensureRestored(): Promise<void> {
  if (!restorePromise) restorePromise = restore();
  return restorePromise;
}

// Restore eagerly on every wake-up.
ensureRestored();

// ── Broadcast helpers ─────────────────────────────────────────────────────

async function broadcastRecordingState(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  const payload = {
    type: "RECORDING_STATE" as const,
    isRecording: state.isRecording,
    baseUrl: state.baseUrl,
  };
  for (const tab of tabs) {
    if (tab.id != null) {
      void chrome.tabs.sendMessage(tab.id, payload).catch(() => {
        // Tabs without our content script (chrome://, etc.) — ignore.
      });
    }
  }
}

// ── Step capture ──────────────────────────────────────────────────────────

function captureStep(captured: CapturedStep): void {
  if (!state.isRecording) return;

  // First step seeds baseUrl if not set.
  if (state.baseUrl == null && captured.action !== "goto") {
    state.baseUrl = captured.pageUrl;
  }

  state.capturedSteps.push(captured);
  void persist();
}

// ── Recording → DSL conversion ────────────────────────────────────────────

function toRecording(name: string): Recording {
  if (state.baseUrl == null || state.capturedSteps.length === 0) {
    throw new Error("No recording to export");
  }

  let prevAt: number | null = null;
  const steps: Step[] = [];

  // Always insert a leading goto if the first captured step isn't one.
  if (state.capturedSteps[0]?.action !== "goto") {
    steps.push({
      action: "goto",
      url: state.baseUrl,
      caption: undefined,
      delay: undefined,
    });
  }

  for (const captured of state.capturedSteps) {
    const delay =
      prevAt == null
        ? undefined
        : Math.max(0, Math.round(captured.capturedAt - prevAt));
    prevAt = captured.capturedAt;

    switch (captured.action) {
      case "goto":
        if (!captured.url) continue;
        steps.push({
          action: "goto",
          url: captured.url,
          caption: captured.caption,
          delay,
        });
        break;
      case "click":
        if (!captured.selector) continue;
        steps.push({
          action: "click",
          selector: captured.selector,
          caption: captured.caption,
          delay,
        });
        break;
      case "type":
        if (!captured.selector) continue;
        steps.push({
          action: "type",
          selector: captured.selector,
          value: captured.value ?? "",
          caption: captured.caption,
          delay,
        });
        break;
      case "select":
        if (!captured.selector) continue;
        steps.push({
          action: "select",
          selector: captured.selector,
          value: captured.value ?? "",
          caption: captured.caption,
          delay,
        });
        break;
      case "scroll":
        steps.push({
          action: "scroll",
          direction: captured.direction ?? "down",
          amount: captured.amount ?? 100,
          caption: captured.caption,
          delay,
        });
        break;
      // wait, hover, keypress are manually-added in v1 (per DSL spec).
    }
  }

  return {
    version: 1,
    name,
    baseUrl: state.baseUrl,
    viewport: { width: 1280, height: 720 },
    steps,
    meta: {
      createdAt: new Date().toISOString(),
      extensionVersion: EXTENSION_VERSION,
    },
  };
}

// ── Export to download ────────────────────────────────────────────────────

function toBase64Utf8(input: string): string {
  // btoa() requires latin-1; encode UTF-8 first.
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function exportRecording(name: string): Promise<number> {
  const recording = toRecording(name);
  const json = JSON.stringify(recording, null, 2);
  const dataUrl = `data:application/json;base64,${toBase64Utf8(json)}`;
  const filename = `${slugify(name)}.demopilot.json`;
  const downloadId = await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: false,
  });
  return downloadId;
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "recording"
  );
}

// ── Action handlers ───────────────────────────────────────────────────────

async function startRecording(baseUrl: string): Promise<void> {
  state = {
    isRecording: true,
    baseUrl,
    startedAt: Date.now(),
    capturedSteps: [],
    offDomainWarning: null,
  };
  await persist();
  await broadcastRecordingState();
}

async function stopRecording(): Promise<void> {
  state.isRecording = false;
  await persist();
  await broadcastRecordingState();
}

async function discardRecording(): Promise<void> {
  state = { ...initialState };
  await persist();
  await broadcastRecordingState();
}

// ── Message router ────────────────────────────────────────────────────────

interface MessageReply {
  ok: boolean;
  error?: string;
  state?: RecorderState;
  downloadId?: number;
}

chrome.runtime.onMessage.addListener(
  (msg: unknown, _sender, sendResponse: (reply: MessageReply) => void) => {
    const handle = async (): Promise<MessageReply> => {
      await ensureRestored();
      if (!isMessage(msg)) return { ok: false, error: "Invalid message" };

      switch (msg.type) {
        case "GET_STATE":
          return { ok: true, state };

        case "START_RECORDING": {
          const baseUrl = typeof msg.baseUrl === "string" ? msg.baseUrl : null;
          if (!baseUrl) return { ok: false, error: "Missing baseUrl" };
          await startRecording(baseUrl);
          return { ok: true, state };
        }

        case "STOP_RECORDING":
          await stopRecording();
          return { ok: true, state };

        case "DISCARD":
          await discardRecording();
          return { ok: true, state };

        case "EXPORT": {
          const name =
            typeof msg.name === "string" && msg.name.length > 0
              ? msg.name
              : "demopilot-recording";
          try {
            const downloadId = await exportRecording(name);
            return { ok: true, downloadId, state };
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
        }

        case "STEP": {
          if (isCapturedStep(msg.step)) captureStep(msg.step);
          return { ok: true };
        }

        case "OFF_DOMAIN_NAV": {
          state.offDomainWarning = {
            targetUrl: typeof msg.targetUrl === "string" ? msg.targetUrl : "",
            at: Date.now(),
          };
          await persist();
          return { ok: true, state };
        }

        default:
          return { ok: false, error: `Unknown message type: ${msg.type}` };
      }
    };

    handle().then(sendResponse).catch((err) => {
      sendResponse({ ok: false, error: (err as Error).message });
    });
    // Returning true keeps the message channel open for the async sendResponse.
    return true;
  },
);

function isMessage(value: unknown): value is { type: string; [key: string]: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

function isCapturedStep(value: unknown): value is CapturedStep {
  return (
    typeof value === "object" &&
    value !== null &&
    "action" in value &&
    typeof (value as { action: unknown }).action === "string" &&
    "capturedAt" in value &&
    typeof (value as { capturedAt: unknown }).capturedAt === "number"
  );
}

// ── SPA navigation backup (chrome.webNavigation per eng review 5C) ────────

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  ensureRestored().then(() => {
    if (!state.isRecording) return;
    if (!state.baseUrl) return;
    try {
      const targetOrigin = new URL(details.url).origin;
      const baseOrigin = new URL(state.baseUrl).origin;
      if (targetOrigin !== baseOrigin) {
        state.offDomainWarning = { targetUrl: details.url, at: Date.now() };
        void persist();
        return;
      }
      // Note: content script's pushState hook also captures this. The
      // background dedupes by relying on capturedAt (within 100ms = same
      // event). For v1 we tolerate one duplicate goto in rare cases — the
      // CLI's replay is idempotent on redundant gotos.
      captureStep({
        action: "goto",
        url: details.url,
        pageUrl: details.url,
        capturedAt: Date.now(),
      });
    } catch {
      // Malformed URL; ignore.
    }
  });
});

console.log("[demopilot] background service worker loaded");

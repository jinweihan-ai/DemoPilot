// DemoPilot popup — runtime entry point.
//
// Three states: idle / recording / complete. Mounts to <div id="app">.
// Design reference: popup-preview.html and the approved mockup at
//   ~/.gstack/projects/DemoPilot/designs/launch-artifacts-20260503/popup-/variant-C.png
//
// Day 1-2 (now): minimal functional UI — Start / Stop / Export / Discard
//   work end-to-end. Layout follows DESIGN.md tokens but isn't pixel-perfect
//   to the mockup yet.
// Days 8-10: polish to match variant-C exactly (per build order).

interface RecorderState {
  isRecording: boolean;
  baseUrl: string | null;
  startedAt: number | null;
  capturedSteps: Array<{ action: string; selector?: string; value?: string }>;
  offDomainWarning: { targetUrl: string; at: number } | null;
}

const root = document.getElementById("app");
if (!root) throw new Error("#app mount point missing");

let state: RecorderState | null = null;

async function loadState(): Promise<void> {
  const reply = (await chrome.runtime.sendMessage({ type: "GET_STATE" })) as
    | { ok: boolean; state?: RecorderState; error?: string }
    | undefined;
  if (reply?.ok && reply.state) {
    state = reply.state;
  }
  render();
}

async function getCurrentTabUrl(): Promise<string | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url ?? null;
}

// ── Renderers ──────────────────────────────────────────────────────────────

function render(): void {
  if (!root) return;
  root.innerHTML = "";

  if (!state) {
    root.appendChild(el("div", { class: "muted" }, "Loading…"));
    return;
  }

  // Header
  const header = el(
    "div",
    { class: "header" },
    el("div", { class: "wordmark" }, "DemoPilot"),
  );
  root.appendChild(header);

  // Off-domain warning takes precedence over the body content
  if (state.offDomainWarning && Date.now() - state.offDomainWarning.at < 60_000) {
    root.appendChild(renderOffDomainWarning(state.offDomainWarning.targetUrl));
  }

  if (!state.isRecording && state.capturedSteps.length === 0) {
    root.appendChild(renderIdle());
  } else if (state.isRecording) {
    root.appendChild(renderRecording());
  } else {
    root.appendChild(renderComplete());
  }

  // Footer
  root.appendChild(
    el(
      "div",
      { class: "footer" },
      anchor("https://github.com/jinweihan-ai/demopilot-dev", "docs"),
      anchor("https://github.com/jinweihan-ai/demopilot-dev", "GitHub"),
    ),
  );
}

function renderIdle(): HTMLElement {
  return el(
    "section",
    { class: "panel" },
    el("h1", { class: "h1" }, "Start recording"),
    button("Start recording", "primary", async () => {
      const url = await getCurrentTabUrl();
      if (!url) {
        alert("No active tab to record.");
        return;
      }
      if (!url.startsWith("http")) {
        alert("DemoPilot only records on http(s) pages.");
        return;
      }
      const reply = (await chrome.runtime.sendMessage({
        type: "START_RECORDING",
        baseUrl: url,
      })) as { ok: boolean; state?: RecorderState; error?: string };
      if (reply?.ok && reply.state) {
        state = reply.state;
        render();
      } else if (reply?.error) {
        alert(reply.error);
      }
    }),
    el(
      "p",
      { class: "muted" },
      "Click Start to capture clicks, typing, and navigation on this page.",
    ),
  );
}

function renderRecording(): HTMLElement {
  if (!state) return el("div");
  return el(
    "section",
    { class: "panel" },
    el(
      "div",
      { class: "recording-row" },
      el("span", { class: "pulse-dot" }),
      el("span", { class: "recording-label" }, "Recording…"),
      el("span", { class: "muted timer" }, formatElapsed(state.startedAt)),
    ),
    el(
      "div",
      { class: "step-count muted" },
      `${state.capturedSteps.length} ${state.capturedSteps.length === 1 ? "step" : "steps"} captured`,
    ),
    renderStepList(state.capturedSteps),
    button("Stop recording", "primary", async () => {
      const reply = (await chrome.runtime.sendMessage({
        type: "STOP_RECORDING",
      })) as { ok: boolean; state?: RecorderState };
      if (reply?.ok && reply.state) {
        state = reply.state;
        render();
      }
    }),
  );
}

function renderComplete(): HTMLElement {
  if (!state) return el("div");

  const nameInput = el("input", {
    class: "name-input",
    type: "text",
    placeholder: "recording name",
    value: defaultName(),
  }) as HTMLInputElement;

  return el(
    "section",
    { class: "panel" },
    el(
      "div",
      { class: "check-row" },
      el("span", { class: "check-icon" }, "✓"),
      el(
        "span",
        {},
        `${state.capturedSteps.length} ${state.capturedSteps.length === 1 ? "step" : "steps"} captured`,
      ),
    ),
    el("label", { class: "muted small" }, "Save as"),
    nameInput,
    renderStepList(state.capturedSteps),
    el(
      "div",
      { class: "actions" },
      button("Export JSON", "primary", async () => {
        const name = nameInput.value.trim() || "demopilot-recording";
        const reply = (await chrome.runtime.sendMessage({
          type: "EXPORT",
          name,
        })) as { ok: boolean; downloadId?: number; error?: string };
        if (!reply?.ok) {
          alert(reply?.error ?? "Export failed");
        }
      }),
      button("Re-record", "secondary", async () => {
        const url = await getCurrentTabUrl();
        if (!url) return;
        const reply = (await chrome.runtime.sendMessage({
          type: "START_RECORDING",
          baseUrl: url,
        })) as { ok: boolean; state?: RecorderState };
        if (reply?.ok && reply.state) {
          state = reply.state;
          render();
        }
      }),
      button("Discard", "tertiary", async () => {
        if (!confirm(`Discard ${state?.capturedSteps.length ?? 0} captured steps?`)) {
          return;
        }
        const reply = (await chrome.runtime.sendMessage({
          type: "DISCARD",
        })) as { ok: boolean; state?: RecorderState };
        if (reply?.ok && reply.state) {
          state = reply.state;
          render();
        }
      }),
    ),
  );
}

function renderOffDomainWarning(targetUrl: string): HTMLElement {
  return el(
    "div",
    { class: "warning" },
    el("strong", {}, "Off-domain navigation blocked"),
    el(
      "div",
      { class: "muted small" },
      `${truncate(targetUrl, 50)} is on a different origin. v1 supports single-origin recordings only.`,
    ),
  );
}

function renderStepList(
  steps: Array<{ action: string; selector?: string; value?: string }>,
): HTMLElement {
  if (steps.length === 0) {
    return el("div", { class: "step-empty muted small" }, "No steps yet.");
  }
  const list = el("ul", { class: "step-list" });
  for (const s of steps) {
    const summary =
      s.selector ?? (s.value ? `value: ${truncate(s.value, 30)}` : s.action);
    const li = el(
      "li",
      { class: "step-item" },
      el("span", { class: "step-action" }, s.action),
      el("code", { class: "step-selector" }, summary),
    );
    list.appendChild(li);
  }
  return list;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function el(
  tag: string,
  attrs: Record<string, string> = {},
  ...children: Array<HTMLElement | string>
): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function button(
  label: string,
  variant: "primary" | "secondary" | "tertiary",
  handler: () => void | Promise<void>,
): HTMLElement {
  const b = el("button", { class: `btn btn-${variant}` }, label);
  b.addEventListener("click", () => {
    void handler();
  });
  return b;
}

function anchor(href: string, label: string): HTMLElement {
  const a = el("a", { href, target: "_blank", rel: "noopener" }, label);
  return a;
}

function formatElapsed(startedAt: number | null): string {
  if (startedAt == null) return "0:00";
  const seconds = Math.floor((Date.now() - startedAt) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function defaultName(): string {
  const now = new Date();
  const pad = (n: number): string => n.toString().padStart(2, "0");
  return `demo-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// ── Boot ──────────────────────────────────────────────────────────────────

void loadState();

// Re-render the timer once per second while recording is open.
setInterval(() => {
  if (state?.isRecording) render();
}, 1000);

// Action types emitted by the LLM agent and consumed by the orchestrator.
//
// The LLM (via Anthropic computer-use or OpenAI computer-use API) responds
// with one of these per-step. The orchestrator hands each action to the
// cinematographer for visual polish, then executes it against Playwright.
//
// Eng review decision 1A: TS-native agent loop. Action types live in shared
// so both the orchestrator and any future Browser Use port can consume them.

export type ActionType =
  | "click"
  | "type"
  | "scroll"
  | "hover"
  | "navigate"
  | "wait"
  | "select"
  | "key"
  | "upload"
  | "done";

interface ActionBase {
  /** LLM-generated natural-language description, used for caption rendering. */
  intent: string;
}

export interface ClickAction extends ActionBase {
  action: "click";
  /** Playwright-style selector: text=, [data-testid=...], or CSS path. */
  selector: string;
}

export interface TypeAction extends ActionBase {
  action: "type";
  selector: string;
  value: string;
}

export interface ScrollAction extends ActionBase {
  action: "scroll";
  direction: "up" | "down" | "left" | "right";
  /** Pixels. */
  amount: number;
}

export interface HoverAction extends ActionBase {
  action: "hover";
  selector: string;
}

export interface NavigateAction extends ActionBase {
  action: "navigate";
  url: string;
}

export interface WaitAction extends ActionBase {
  action: "wait";
  /** Milliseconds. */
  ms: number;
}

export interface SelectAction extends ActionBase {
  action: "select";
  selector: string;
  value: string;
}

export interface KeyAction extends ActionBase {
  action: "key";
  /** Single key or shortcut (e.g., "Enter", "Escape", "Ctrl+S"). */
  key: string;
  selector?: string;
}

export interface UploadAction extends ActionBase {
  action: "upload";
  /**
   * Selector for the visible click target — the drop zone or "Choose
   * file" button the user would click. The cursor animates here and
   * the click ripple plays. The actual file input may be a hidden
   * descendant; the orchestrator finds it automatically.
   */
  selector: string;
  /** Absolute path to the local file to upload. */
  path: string;
}

/** Emitted by the LLM when it decides the demo is complete. */
export interface DoneAction extends ActionBase {
  action: "done";
}

export type Action =
  | ClickAction
  | TypeAction
  | ScrollAction
  | HoverAction
  | NavigateAction
  | WaitAction
  | SelectAction
  | KeyAction
  | UploadAction
  | DoneAction;

/**
 * One action's recorded execution timing, used by the cinematographer to
 * align caption overlays to the recorded video timeline.
 */
export interface ActionTiming {
  action: Action;
  /** Milliseconds since orchestrator start (page-recording epoch). */
  startMs: number;
  endMs: number;
  /** True if the action completed; false if it errored or was skipped. */
  success: boolean;
}

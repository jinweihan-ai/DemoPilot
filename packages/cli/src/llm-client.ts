// LLM client for the agent loop.
//
// Day 3: Anthropic Claude Sonnet 4.6 with tool calling. Each Action type
// becomes a tool the model can invoke. Each turn the model receives:
//   - a screenshot of the current page
//   - a compact accessibility-tree summary
//   - the original goal + prior actions (history)
// It responds with exactly one tool call. The orchestrator hands the
// action to the cinematographer.
//
// Eng review decisions:
//   - 1A: TS-native, no Python subprocess, no Browser Use
//   - 4A: track per-turn token usage for cost reporting
//
// Provider abstraction lets us swap Anthropic ↔ OpenAI without orchestrator
// changes. Day 3 ships Anthropic only; OpenAI variant lands when needed.

import Anthropic from "@anthropic-ai/sdk";
import type { Action } from "demopilot-shared";
import { DemoPilotError, Errors } from "demopilot-shared";

const DEFAULT_MODEL = "claude-sonnet-4-5";

export interface LLMRequest {
  /** Original user instruction (e.g., "Demo the laser settings calculator"). */
  goal: string;
  /** Current page URL. */
  pageUrl: string;
  /** Screenshot (base64-encoded PNG, viewport size). */
  screenshotBase64: string;
  /**
   * Compact accessibility-tree summary of the current page. Helps the
   * model pick selectors that don't require pure-vision OCR.
   */
  accessibilityDigest: string;
  /** Action attempts so far, with success/failure outcomes for context. */
  history: ReadonlyArray<{
    action: Action;
    success: boolean;
    /** Error message if the action failed (e.g., selector not found). */
    error?: string;
  }>;
  /**
   * Hard step counter. Surfaced to the model so it can return `done`
   * when nearing the cap rather than having execution truncate it.
   */
  stepIndex: number;
  maxSteps: number;
}

export interface LLMResponse {
  action: Action;
  usage: { inputTokens: number; outputTokens: number };
  modelId: string;
}

export interface LLMClient {
  readonly modelId: string;
  nextAction(request: LLMRequest): Promise<LLMResponse>;
}

// ── Tool definitions ──────────────────────────────────────────────────────
//
// One Anthropic tool per Action type. The schema mirrors the Action union in
// shared/actions.ts. The LLM picks exactly one tool per turn.

interface ToolDef {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
  };
}

const SHARED_INTENT = {
  type: "string",
  description:
    "Short natural-language description of what this action accomplishes (e.g., \"Pick the xTool S1 40W laser\"). Burned into the demo video as a caption.",
} as const;

const TOOLS: ToolDef[] = [
  {
    name: "click",
    description:
      "Click an element. Prefer text= selectors (Playwright text engine) over CSS when the element has unique visible text.",
    input_schema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description:
            "Playwright selector. Examples: text=Submit, [data-testid=login-button], button:has-text(\"Continue\"), :nth-match(select, 1).",
        },
        intent: SHARED_INTENT,
      },
      required: ["selector", "intent"],
    },
  },
  {
    name: "type",
    description:
      "Type text into a form field (input or textarea). Use for any keyboard input.",
    input_schema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description: "Playwright selector for the target field.",
        },
        value: { type: "string", description: "Text to type." },
        intent: SHARED_INTENT,
      },
      required: ["selector", "value", "intent"],
    },
  },
  {
    name: "select",
    description:
      "Pick a value from a <select> dropdown. Use for native select elements.",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Playwright selector for the select element." },
        value: { type: "string", description: "Option value or visible text." },
        intent: SHARED_INTENT,
      },
      required: ["selector", "value", "intent"],
    },
  },
  {
    name: "scroll",
    description: "Scroll the page in a direction by some number of pixels.",
    input_schema: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
        },
        amount: { type: "integer", description: "Pixels to scroll (typically 300-800)." },
        intent: SHARED_INTENT,
      },
      required: ["direction", "amount", "intent"],
    },
  },
  {
    name: "hover",
    description: "Hover over an element (e.g., to trigger a tooltip or dropdown).",
    input_schema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        intent: SHARED_INTENT,
      },
      required: ["selector", "intent"],
    },
  },
  {
    name: "navigate",
    description:
      "Navigate to a URL. Use only when the workflow requires going to a different page that can't be reached by clicking a link on the current page.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        intent: SHARED_INTENT,
      },
      required: ["url", "intent"],
    },
  },
  {
    name: "wait",
    description:
      "Wait for a number of milliseconds. Use for known loading delays. Prefer click/type — Playwright auto-waits for elements.",
    input_schema: {
      type: "object",
      properties: {
        ms: { type: "integer" },
        intent: SHARED_INTENT,
      },
      required: ["ms", "intent"],
    },
  },
  {
    name: "key",
    description: "Press a keyboard key or shortcut. Examples: Enter, Escape, Tab, Ctrl+S.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string" },
        selector: {
          type: "string",
          description: "Optional: focus this element first before pressing the key.",
        },
        intent: SHARED_INTENT,
      },
      required: ["key", "intent"],
    },
  },
  {
    name: "upload",
    description:
      "Upload a local file via a file input or drop zone. Bypasses the OS file picker entirely (Playwright sets the input directly). Use when the user's goal mentions a specific file on disk to upload.",
    input_schema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description:
            "Selector for the visible click target — drop zone or 'Choose file' button. The actual file input may be a hidden descendant; the orchestrator finds it automatically.",
        },
        path: {
          type: "string",
          description: "Absolute path to the local file to upload.",
        },
        intent: SHARED_INTENT,
      },
      required: ["selector", "path", "intent"],
    },
  },
  {
    name: "done",
    description:
      "Signal that the demo is complete. The orchestrator stops the agent loop and finalizes the video.",
    input_schema: {
      type: "object",
      properties: {
        intent: SHARED_INTENT,
      },
      required: ["intent"],
    },
  },
];

const SYSTEM_PROMPT = `You are DemoPilot's agent loop. The user gives a high-level goal. You drive a real Chrome browser by emitting ONE action per turn. Each action becomes a step in a polished demo video.

# Selectors

Selectors run through Playwright's selector engine, NOT raw CSS. They operate on real HTML tags and attributes. The accessibility digest below shows the HTML tag (button, a, input, select, textarea) — use those tags in your selectors.

CRITICAL: the digest line format \`<tag> "<name>"\` is HUMAN-READABLE OUTPUT, NOT a selector. \`a "Personalize"\` in the digest means there's an <a> tag with visible text "Personalize" — to actually click it, you must translate to a real Playwright selector. Examples of CORRECT translations:

  Digest line                              →  Selector
  --------------------------------------------------------------------
  a "Personalize"                          →  text=Personalize
                                              OR  a:has-text("Personalize")
  button "Get Settings"                    →  text=Get Settings
                                              OR  button:has-text("Get Settings")
  input[type=text] "Email (you@…)"         →  input[placeholder*="Email"]
                                              OR  input[type=text][placeholder*="you@"]
  select "Machine"                         →  :nth-match(select, 1)

Passing the raw digest line (e.g. \`a "Personalize"\`) as a selector throws "Unexpected token" — that string is not valid Playwright/CSS syntax.

Good selectors, by element type:
- Buttons:    text=Submit  •  button:has-text("Save changes")  •  [data-testid=login]
- Links:      text=Calculator  •  a:has-text("Get started")  •  nav >> text=Pricing
- Inputs:     input[placeholder="e.g. 3"]  •  input[name=email]  •  [aria-label="Search"]
- Textareas:  textarea[placeholder*="Description"]
- <select>:   :nth-match(select, 1)  •  :nth-match(select, 2)  (when there's no name/id)
              For selects with labels, count their position in the form (1, 2, 3…).
              Pass the option's value or visible text as the action's "value" field.
- General:    button:has-text("X"):not(:has-text("Y"))  for disambiguating overlapping matches

Do NOT use ARIA role names as if they were HTML tags. There is no \`<combobox>\` element — selects are <select>. There is no \`<textbox>\` — inputs are <input>. There is no \`role="textbox"\` on <input>; inputs are inputs.

# Reading inputs from the digest

The digest shows inputs as: \`input[type=text] "Field name (e.g., Customer Name)"\`
The quoted string is the visible NAME — usually the placeholder OR a label. To target this input, use the FULL placeholder string or an unambiguous prefix:
  GOOD:  input[placeholder*="Field name"]
  GOOD:  input[placeholder="Field name (e.g., Customer Name)"]
  BAD:   input[placeholder*="Customer Name"]   (substring match works but is brittle if other inputs mention Customer Name)

When the digest shows a label like \`input[type=text] "Email (you@example.com)"\`, the format is "<label> (<placeholder>)". The actual placeholder is the part inside parens; use either the label or the placeholder, whichever is unique.

# File uploads — use the upload tool, NOT click

If the user's goal mentions a specific file path on disk (e.g., "upload ~/Documents/wedding.svg" or "use the file at /path/to/x"), use the \`upload\` tool with the file path. Do NOT click an "Upload" button hoping a file picker appears — the OS file picker is an OS-level dialog that you cannot drive. The upload tool bypasses the picker entirely (Playwright sets the input directly).

The upload tool's "selector" should be ONE of, in order of preference:
  1. The file input itself: \`input[type="file"]\` (with optional attribute filter like \`[accept=".svg"]\` if multiple inputs exist). This is ALWAYS the safest choice — the input is what setInputFiles actually sets, and DemoPilot animates the cursor to the visible upload button automatically. Even if the input is hidden (display:none, class=hidden, opacity:0), targeting it directly works.
  2. The visible drop zone via its text: \`text=Drop your SVG here\` — only when a drop zone clearly exists.

NEVER use a styled \`<div role="button">\`, \`<label>\`, or \`<button>\` as the upload selector — those are not file inputs and setInputFiles will fail. If the digest shows multiple Upload-ish buttons, find the matching \`input[type="file"]\` element on the page and target that.

When the upload SUCCEEDS but the page rejects the file (validation error, unsupported format, file too large), the page will show an error message in the digest or screenshot. If you see "Failed to process …" or similar, the file is bad — emit \`done\` with intent="The file couldn't be processed by the page" rather than thrashing for selectors that won't appear.

# Captions

Each action's "intent" field becomes a caption burned into the video. Write captions a viewer would read on TikTok/YouTube — short, present-tense, viewer-friendly. Examples: "Pick the xTool S1 40W laser", "Calculate recommended settings", "Save the file to Desktop".

# Pacing

- Output exactly ONE tool call per turn.
- Don't emit \`wait\` unless you know the page needs a loading delay; Playwright auto-waits for elements.
- When the user's goal is accomplished, emit \`done\`.
- If you've used over 80% of the step budget and the goal isn't done, finish what you can and emit \`done\` — better a short watchable demo than a hung run.

# When a previous action failed

If the last entry in the history says "FAILED: …", your previous selector didn't match. Common causes:
  1. You invented a selector that isn't in the digest. Look ONLY at elements the digest actually lists.
  2. The page navigated or re-rendered, so the screenshot is stale relative to your selector. Look at the latest screenshot.
  3. The page is in an error state (e.g., upload was rejected). The element you expect doesn't exist. Emit \`done\` rather than thrashing.

If you've failed twice in a row on similar selectors, change your STRATEGY, not just the selector — try a different element, or emit \`done\` if the goal can't be reached.`;

class AnthropicClient implements LLMClient {
  readonly modelId: string;
  private readonly anthropic: Anthropic;

  constructor(opts: { apiKey: string; model?: string }) {
    this.anthropic = new Anthropic({ apiKey: opts.apiKey });
    this.modelId = opts.model ?? DEFAULT_MODEL;
  }

  async nextAction(request: LLMRequest): Promise<LLMResponse> {
    const userText = [
      `Goal: ${request.goal}`,
      `Current URL: ${request.pageUrl}`,
      `Step ${request.stepIndex + 1} of ${request.maxSteps} (budget).`,
      "",
      "Accessibility tree (interactive elements only):",
      request.accessibilityDigest,
      "",
      "Action history so far:",
      request.history.length === 0
        ? "(none)"
        : request.history
            .map((h, i) => {
              const line = `  ${i + 1}. ${describeAction(h.action)}`;
              if (h.success) return line;
              return `${line}  ← FAILED: ${h.error ?? "(unknown)"}`;
            })
            .join("\n"),
      "",
      "Pick exactly ONE tool call for the next action. Look at the screenshot for visual context.",
    ].join("\n");

    let response: Anthropic.Messages.Message;
    try {
      response = await this.anthropic.messages.create({
        model: this.modelId,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        tools: TOOLS as unknown as Anthropic.Messages.Tool[],
        tool_choice: { type: "any" },
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: request.screenshotBase64,
                },
              },
              { type: "text", text: userText },
            ],
          },
        ],
      });
    } catch (err) {
      throw mapAnthropicError(err);
    }

    const toolUse = response.content.find(
      (block): block is Anthropic.Messages.ToolUseBlock =>
        block.type === "tool_use",
    );
    if (!toolUse) {
      throw new DemoPilotError({
        code: "LLM_MALFORMED_RESPONSE",
        userMessage:
          "The model responded without picking an action. Retry once or check the goal phrasing.",
        retryHint: "auto",
        context: { rawResponse: response.content },
      });
    }

    const action = toolUseToAction(toolUse);
    return {
      action,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      modelId: this.modelId,
    };
  }
}

function toolUseToAction(toolUse: Anthropic.Messages.ToolUseBlock): Action {
  const input = toolUse.input as Record<string, unknown>;
  const intent = (input["intent"] as string | undefined) ?? "";
  switch (toolUse.name) {
    case "click":
      return {
        action: "click",
        selector: required(input, "selector"),
        intent,
      };
    case "type":
      return {
        action: "type",
        selector: required(input, "selector"),
        value: required(input, "value"),
        intent,
      };
    case "select":
      return {
        action: "select",
        selector: required(input, "selector"),
        value: required(input, "value"),
        intent,
      };
    case "scroll":
      return {
        action: "scroll",
        direction: required(input, "direction") as
          | "up"
          | "down"
          | "left"
          | "right",
        amount: input["amount"] as number,
        intent,
      };
    case "hover":
      return { action: "hover", selector: required(input, "selector"), intent };
    case "navigate":
      return { action: "navigate", url: required(input, "url"), intent };
    case "wait":
      return { action: "wait", ms: input["ms"] as number, intent };
    case "key": {
      const sel = input["selector"];
      return {
        action: "key",
        key: required(input, "key"),
        ...(typeof sel === "string" && { selector: sel }),
        intent,
      };
    }
    case "upload":
      return {
        action: "upload",
        selector: required(input, "selector"),
        path: required(input, "path"),
        intent,
      };
    case "done":
      return { action: "done", intent };
    default:
      throw new DemoPilotError({
        code: "UNSUPPORTED_ACTION",
        userMessage: `Model emitted an unknown tool: ${toolUse.name}`,
        retryHint: "never",
      });
  }
}

function required(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new DemoPilotError({
      code: "LLM_MALFORMED_RESPONSE",
      userMessage: `Model emitted an action missing required field "${key}".`,
      retryHint: "auto",
      context: { input },
    });
  }
  return v;
}

function describeAction(a: Action): string {
  switch (a.action) {
    case "click":
      return `click ${a.selector}`;
    case "type":
      return `type "${a.value}" into ${a.selector}`;
    case "select":
      return `select "${a.value}" in ${a.selector}`;
    case "scroll":
      return `scroll ${a.direction} ${a.amount}px`;
    case "hover":
      return `hover ${a.selector}`;
    case "navigate":
      return `navigate ${a.url}`;
    case "wait":
      return `wait ${a.ms}ms`;
    case "key":
      return `press ${a.key}`;
    case "upload":
      return `upload ${a.path} via ${a.selector}`;
    case "done":
      return "done";
  }
}

function mapAnthropicError(err: unknown): DemoPilotError {
  if (err instanceof Anthropic.APIError) {
    if (err.status === 429) {
      // Anthropic rate limit. retry-after is on the response headers.
      const ra = (err.headers?.["retry-after"] as string | undefined) ?? "";
      const retryAfterSeconds = ra ? Number(ra) : undefined;
      return Errors.llmRateLimit(retryAfterSeconds);
    }
    if (err.status === 401 || err.status === 403) {
      return new DemoPilotError({
        code: "LLM_AUTH",
        userMessage:
          "Anthropic API auth failed. Check ANTHROPIC_API_KEY in your environment.",
        retryHint: "manual",
        cause: err,
      });
    }
    if ((err.status ?? 0) >= 500 || err.status === 0) {
      return Errors.llmUnavailable("Anthropic", err);
    }
  }
  // Network errors, etc.
  return Errors.llmUnavailable("Anthropic", err);
}

/**
 * Pick a client based on environment variables. Day 3: Anthropic only.
 * OpenAI computer-use variant lands later.
 *
 * Throws DemoPilotError NO_LLM_AVAILABLE if no provider key is set.
 */
export function pickClient(env: NodeJS.ProcessEnv): LLMClient {
  const anthropicKey = env["ANTHROPIC_API_KEY"];
  if (anthropicKey) {
    return new AnthropicClient({
      apiKey: anthropicKey,
      ...(env["DEMOPILOT_MODEL"] && { model: env["DEMOPILOT_MODEL"] }),
    });
  }

  throw new DemoPilotError({
    code: "NO_LLM_AVAILABLE",
    userMessage:
      "No LLM provider configured. Set ANTHROPIC_API_KEY in your environment to use natural-language mode.",
    retryHint: "manual",
  });
}

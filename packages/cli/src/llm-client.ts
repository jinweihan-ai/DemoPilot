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

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve as resolvePath, sep } from "node:path";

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
  /**
   * Optional absolute path to the demo target's source code. When set,
   * the agent gets `search_code` and `read_file` tools so it can ground
   * its selectors in real component code (e.g., look up the actual
   * data-testid for a button instead of guessing). Restricted to paths
   * inside this root.
   */
  sourceRoot?: string;
}

export interface LLMResponse {
  action: Action;
  /** Cumulative usage *for this turn* (tool-loop iterations included). */
  usage: { inputTokens: number; outputTokens: number };
  modelId: string;
}

/**
 * Persistent multi-turn conversation state. Owned by the orchestrator,
 * reused across `nextAction` calls so the model sees its OWN prior
 * reasoning + tool results — not just compressed action skeletons.
 *
 * The session grows turn by turn. Old turns (older than KEEP_TURNS)
 * are dropped wholesale to keep the context window bounded; the action
 * summary in each new user message preserves the high-level sequence
 * across the trim line.
 */
export interface LLMSession {
  /** Anthropic-format conversation. Mutated each turn by nextAction. */
  messages: Anthropic.Messages.MessageParam[];
  /** Cumulative input tokens across the whole session. */
  totalInput: number;
  /** Cumulative output tokens. */
  totalOutput: number;
  /** Whether this is turn 1 (used to embed the goal in the first user msg). */
  turnsCompleted: number;
  /**
   * The action tool_use_id from the previous turn that hasn't yet been
   * paired with a tool_result. Anthropic enforces "every tool_use must
   * be followed by a tool_result in the next user message"; the action
   * we return is itself a tool_use, so the next nextAction() call must
   * include a tool_result for it (reporting success or failure based
   * on what the orchestrator did with the action).
   */
  pendingActionToolUseId?: string;
}

export function createLLMSession(): LLMSession {
  return { messages: [], totalInput: 0, totalOutput: 0, turnsCompleted: 0 };
}

export interface LLMClient {
  readonly modelId: string;
  /**
   * Run one agent turn against the LLM. Mutates `session.messages` —
   * appends the new user message, runs the inner tool loop, appends
   * the assistant's response. Returns the action the agent settled on.
   *
   * The session is REQUIRED — there's no stateless variant. If you
   * want a fresh start, pass a new session from `createLLMSession()`.
   */
  nextAction(session: LLMSession, request: LLMRequest): Promise<LLMResponse>;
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

// ── Code-introspection tools (only registered when sourceRoot is set) ────
//
// These don't end the turn — they let the agent look up real selectors
// from the demo target's source before committing to an action. After
// the model uses one of these, the orchestrator returns the result and
// the model continues thinking. The turn ends only when the model
// emits a real action tool (click/type/etc.) or `done`.

const CODE_TOOLS: ToolDef[] = [
  {
    name: "search_code",
    description:
      "Search the demo target's source code (ripgrep). Use BEFORE committing to a selector when uncertain, or AFTER a selector failure to find the real one. Excludes node_modules / .next / dist. Returns up to ~80 matching lines with file paths.",
    input_schema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description:
            "ripgrep regex pattern. Examples: 'data-testid=\"upload' to find upload-related testids; 'placeholder=' inside a known file; 'Personalize' to find any component mentioning that text.",
        },
        filetype: {
          type: "string",
          description:
            "Optional file-type filter: 'tsx' | 'jsx' | 'ts' | 'js' | 'vue' | 'svelte' | 'html' | 'css'. Skip for cross-file search.",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "read_file",
    description:
      "Read a file from the demo target's source code, relative to source root. Use after search_code to see the full component (props, conditional rendering, exact attribute values). Capped at 400 lines per call — use lineStart/lineCount for big files.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path relative to source root (e.g. 'app/personalize/page.tsx' or 'components/SVGUploader.tsx'). Absolute paths or '..' traversal are rejected.",
        },
        lineStart: {
          type: "number",
          description: "Optional 1-indexed start line.",
        },
        lineCount: {
          type: "number",
          description: "Optional number of lines to read (max 400).",
        },
      },
      required: ["path"],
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

If you've failed twice in a row on similar selectors, change your STRATEGY, not just the selector — try a different element, or emit \`done\` if the goal can't be reached.

# Source-code tools (when available)

If the user provided the demo target's source code, you'll see two extra tools: \`search_code\` and \`read_file\`. These DO NOT end the turn — you can call them, see the result, then call them again, and finally emit a real action.

## HARD RULES (read carefully)

1. **MAXIMUM 2 code-tool calls per agent turn.** After 2 lookups you MUST emit an action. The runtime enforces this — on the 3rd attempt code tools disappear and you're forced to pick an action anyway.
2. **NEVER search for something you already saw in the digest or in a previous search result.** If \`search_code('Add Tag')\` returned 5 matches in the previous lookup, do NOT call it again. Re-read the previous result; the data is still there.
3. **NEVER search for something the screenshot already shows.** If you can see a "+ Add" button on screen, click it — don't go look up its source.
4. **The action you JUST PERFORMED probably worked.** If your previous action succeeded (no FAILED in history), the page state has progressed. The next action is usually obvious from the new screenshot — just do it. Don't search "to confirm".

## Use them WHEN
  - A previous selector FAILED and you're retrying. One \`search_code\` for the failing text usually surfaces the right selector.
  - You're about to do a CRITICAL action (file upload, form submit) on a selector you're not sure of. ONE search to verify.

## Don't use them WHEN
  - The digest already shows the element clearly.
  - The screenshot shows the button you need to click.
  - You're repeating an action you've done successfully before (e.g. clicking "+ Add Tag" a second time to add another row — the button is still there, click it).
  - Static landing pages, navigation links, simple form fields.

Useful patterns: \`search_code('data-testid="upload')\`, \`search_code('Personalize', filetype: 'tsx')\`, \`read_file('components/Foo.tsx', lineStart: 50, lineCount: 80)\`.

The PRODUCT of these tools is a better selector for your NEXT action. They are a means, not an end. If you're on lookup #2 and still uncertain, COMMIT to your best guess — the agent retry loop will tell you if you're wrong.`;

class AnthropicClient implements LLMClient {
  readonly modelId: string;
  private readonly anthropic: Anthropic;

  constructor(opts: { apiKey: string; model?: string }) {
    this.anthropic = new Anthropic({ apiKey: opts.apiKey });
    this.modelId = opts.model ?? DEFAULT_MODEL;
  }

  async nextAction(
    session: LLMSession,
    request: LLMRequest,
  ): Promise<LLMResponse> {
    // Build this turn's user message. The conversation history (assistant
    // reasoning + previous tool results) is already in session.messages —
    // we just append the new turn-opening prompt.
    //
    // First turn: include the goal verbatim. Subsequent turns: just step
    // counter + URL + digest + recent action summary. The conversation
    // already shows past actions, but a compact summary helps the model
    // get oriented without re-reading 10 turns of nested tool calls.
    const isFirstTurn = session.turnsCompleted === 0;
    const recentHistory = compactHistory(request.history, 6);
    const userText = [
      isFirstTurn ? `Goal: ${request.goal}` : null,
      `Step ${request.stepIndex + 1} of ${request.maxSteps}.  URL: ${request.pageUrl}`,
      "",
      "Accessibility tree (interactive elements only):",
      request.accessibilityDigest,
      recentHistory ? "" : null,
      recentHistory ? "Recent actions:" : null,
      recentHistory,
      "",
      isFirstTurn && request.sourceRoot
        ? `Source code is available at ${request.sourceRoot}. Use search_code / read_file when you need to verify selectors.`
        : null,
    ]
      .filter((line): line is string => line !== null)
      .join("\n");

    // Build the new user message. If the previous turn's action is
    // still pending (its tool_use is the most recent assistant block,
    // unpaired), Anthropic requires we prepend a tool_result for it
    // here. The orchestrator-side outcome of that action lives in
    // request.history's last entry.
    const userContent: Array<
      | Anthropic.Messages.TextBlockParam
      | Anthropic.Messages.ImageBlockParam
      | Anthropic.Messages.ToolResultBlockParam
    > = [];
    if (session.pendingActionToolUseId) {
      const prev = request.history[request.history.length - 1];
      const ok = prev?.success ?? true;
      const errMsg = prev?.error ?? "(unknown error)";
      userContent.push({
        type: "tool_result",
        tool_use_id: session.pendingActionToolUseId,
        is_error: !ok,
        content: ok
          ? "Action executed successfully."
          : `Action FAILED: ${errMsg}`,
      });
      session.pendingActionToolUseId = undefined;
    }
    userContent.push({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: request.screenshotBase64,
      },
    });
    userContent.push({ type: "text", text: userText });
    session.messages.push({ role: "user", content: userContent });

    // Tools available this turn: actions always, code tools only when
    // sourceRoot is set. Within the inner tool loop, code tools are
    // dropped after the budget is exhausted to force a commit.
    const tools = request.sourceRoot ? [...TOOLS, ...CODE_TOOLS] : TOOLS;

    const turnInputStart = session.totalInput;
    const turnOutputStart = session.totalOutput;
    // Allow at most this many code-tool calls per agent turn.
    const MAX_CODE_LOOKUPS_PER_TURN = 2;
    const MAX_TOOL_ITERATIONS = MAX_CODE_LOOKUPS_PER_TURN + 1;

    for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
      // Final iteration: drop the code tools entirely so the model
      // MUST pick an action. tool_choice="any" forces a selection
      // from the remaining tools, which now contain only actions.
      // This converts what was previously a "iteration cap → throw"
      // failure mode into a "commit something" mode.
      const codeBudgetExhausted = iter >= MAX_CODE_LOOKUPS_PER_TURN;
      const toolsThisCall = codeBudgetExhausted ? TOOLS : tools;

      let response: Anthropic.Messages.Message;
      try {
        response = await this.anthropic.messages.create({
          model: this.modelId,
          max_tokens: 1024,
          // temperature=0 makes the action sequence + intent text
          // close to deterministic across runs of the same goal —
          // critical for `record` since users iterate on script
          // narrative and don't want each re-record to produce a
          // structurally different demo. (Doesn't fully eliminate
          // variance — page state, screenshot encoding, and tool-
          // result content shift across runs — but removes the
          // single biggest source.)
          temperature: 0,
          system: SYSTEM_PROMPT,
          tools: toolsThisCall as unknown as Anthropic.Messages.Tool[],
          tool_choice: { type: "any" },
          messages: session.messages,
        });
      } catch (err) {
        throw mapAnthropicError(err);
      }
      session.totalInput += response.usage.input_tokens;
      session.totalOutput += response.usage.output_tokens;

      const toolUses = response.content.filter(
        (block): block is Anthropic.Messages.ToolUseBlock =>
          block.type === "tool_use",
      );
      if (toolUses.length === 0) {
        throw new DemoPilotError({
          code: "LLM_MALFORMED_RESPONSE",
          userMessage:
            "The model responded without picking an action. Retry once or check the goal phrasing.",
          retryHint: "auto",
          context: { rawResponse: response.content },
        });
      }

      // If any tool_use is a real action (or done), it's the turn's
      // outcome. Append the assistant's response so the next turn
      // sees its own reasoning, record the action's tool_use_id so
      // we pair it with a tool_result on the next turn, then return.
      const actionTool = toolUses.find((t) => !isCodeToolName(t.name));
      if (actionTool) {
        session.messages.push({ role: "assistant", content: response.content });
        session.pendingActionToolUseId = actionTool.id;
        // Trim old turns to keep the context window bounded for long demos.
        trimSession(session);
        session.turnsCompleted += 1;
        return {
          action: toolUseToAction(actionTool),
          usage: {
            inputTokens: session.totalInput - turnInputStart,
            outputTokens: session.totalOutput - turnOutputStart,
          },
          modelId: this.modelId,
        };
      }

      // All tools were code tools. Execute, append results, loop. If
      // this iteration exhausts the code budget, append a nudge to
      // the last result so the model sees it before its next turn
      // (where code tools won't exist).
      session.messages.push({ role: "assistant", content: response.content });
      const willExhaustBudget = iter + 1 >= MAX_CODE_LOOKUPS_PER_TURN;
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (let i = 0; i < toolUses.length; i++) {
        const tool = toolUses[i]!;
        let result = await executeCodeTool(
          tool.name,
          tool.input as Record<string, unknown>,
          request.sourceRoot,
        );
        const isLast = i === toolUses.length - 1;
        if (isLast && willExhaustBudget) {
          result +=
            `\n\n(System: code-lookup budget exhausted — ` +
            `${MAX_CODE_LOOKUPS_PER_TURN} searches used this turn. ` +
            `Your NEXT response must be an action tool — code tools ` +
            `have been removed. Pick the best action with what you ` +
            `know now, or emit \`done\` if genuinely stuck.)`;
        }
        toolResults.push({
          type: "tool_result",
          tool_use_id: tool.id,
          content: result,
        });
      }
      session.messages.push({ role: "user", content: toolResults });
    }

    // Unreachable: the final iteration drops code tools and
    // tool_choice="any" forces a selection. If we hit this, model
    // returned no tool_use blocks — surface that clearly.
    throw new DemoPilotError({
      code: "LLM_MALFORMED_RESPONSE",
      userMessage:
        "Model didn't commit to an action even after code tools were " +
        "removed. Retry once or check the goal phrasing.",
      retryHint: "manual",
    });
  }
}

/**
 * Compact action-history line for the user message header. Includes
 * the LLM's own intent caption so it can recognize patterns it has
 * already established (e.g. "I added a name tag last turn — adding
 * another one is the same action"). Capped to last N entries plus
 * any FAILED ones, since failures are critical context.
 */
function compactHistory(
  history: ReadonlyArray<{ action: Action; success: boolean; error?: string }>,
  keepLast: number,
): string {
  if (history.length === 0) return "";
  // Always include failures regardless of position.
  const recentSlice = history.slice(-keepLast);
  const olderFailures = history
    .slice(0, Math.max(0, history.length - keepLast))
    .filter((h) => !h.success);
  const visible = [...olderFailures, ...recentSlice];
  if (visible.length === 0) return "";
  return visible
    .map((h) => {
      const intent = h.action.intent ? ` — "${h.action.intent}"` : "";
      const desc = describeAction(h.action) + intent;
      return h.success
        ? `  • ${desc}`
        : `  ✗ ${desc}  [FAILED: ${h.error ?? "unknown"}]`;
    })
    .join("\n");
}

/**
 * Drop old turns from the session to keep context bounded. A "turn" is
 * the segment from one image-bearing user message up to (but not
 * including) the next. We always keep the most recent N turns intact;
 * older turns get dropped wholesale (entire user-assistant cycles).
 *
 * Tool-use IDs are unique per LLM call, so we never have orphan
 * references after a wholesale-drop.
 *
 * KEEP_TURNS=3 because each turn carries a full PNG screenshot (~12-50K
 * tokens). Five turns of images alone could approach the 200K context
 * limit before we even count digests / tool_results / assistant text.
 * The compact action-history text in each new user message preserves
 * the high-level sequence across the trim line, so the model never
 * loses sight of what it has been doing — just the verbose past frames.
 */
const KEEP_TURNS = 3;

function trimSession(session: LLMSession): void {
  const messages = session.messages;
  // Find indices of user messages with image content (= turn starts).
  const turnStarts: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    if (m.content.some((b) => (b as { type: string }).type === "image")) {
      turnStarts.push(i);
    }
  }
  if (turnStarts.length <= KEEP_TURNS) return;
  const cutoff = turnStarts[turnStarts.length - KEEP_TURNS]!;
  if (cutoff === 0) return;

  const trimmed = messages.slice(cutoff);
  // The new first message is a turn-starting user message. Its content
  // may begin with a tool_result paired to the dropped previous turn's
  // action tool_use — orphaned by the trim. Strip those so we don't
  // hit "tool_result without matching tool_use" on the next API call.
  // The image + text in the message survive untouched.
  const first = trimmed[0]!;
  if (first.role === "user" && Array.isArray(first.content)) {
    const cleaned = first.content.filter(
      (b) => (b as { type: string }).type !== "tool_result",
    );
    trimmed[0] = { ...first, content: cleaned };
  }
  session.messages = trimmed;
}

/** True if this tool name is a code-introspection tool (not an action). */
function isCodeToolName(name: string): boolean {
  return name === "search_code" || name === "read_file";
}

/**
 * Execute a code-introspection tool call and return its text result for
 * feeding back to the LLM. Errors are returned as text (so the model
 * can react) rather than thrown — the surrounding agent loop only
 * cares about action-tool failures.
 */
async function executeCodeTool(
  name: string,
  input: Record<string, unknown>,
  sourceRoot: string | undefined,
): Promise<string> {
  if (!sourceRoot) {
    return "ERROR: source code is not available for this run.";
  }
  try {
    if (name === "search_code") {
      const pattern = String(input["pattern"] ?? "");
      const filetype = input["filetype"] as string | undefined;
      if (!pattern) return "ERROR: search_code requires a 'pattern'.";
      return await runRipgrep(pattern, sourceRoot, filetype);
    }
    if (name === "read_file") {
      const rawPath = String(input["path"] ?? "");
      const lineStart =
        typeof input["lineStart"] === "number"
          ? (input["lineStart"] as number)
          : undefined;
      const lineCount =
        typeof input["lineCount"] === "number"
          ? (input["lineCount"] as number)
          : undefined;
      if (!rawPath) return "ERROR: read_file requires a 'path'.";
      return await readSourceFile(rawPath, sourceRoot, lineStart, lineCount);
    }
    return `ERROR: unknown code tool '${name}'.`;
  } catch (err) {
    return `ERROR: ${(err as Error).message}`;
  }
}

const RG_EXCLUDES = [
  "!node_modules",
  "!.next",
  "!.git",
  "!dist",
  "!build",
  "!.turbo",
  "!.cache",
  "!coverage",
  "!*.lock",
  "!*.log",
];

const SEARCH_OUTPUT_CAP = 6000; // chars sent back to the LLM
const SEARCH_LINE_CAP = 80;

/** Run ripgrep against the source root. Returns LLM-friendly text. */
function runRipgrep(
  pattern: string,
  sourceRoot: string,
  filetype: string | undefined,
): Promise<string> {
  const args = ["-n", "--column", "--no-heading", "-S", "--max-count", "20"];
  for (const g of RG_EXCLUDES) args.push("--glob", g);
  if (filetype) args.push("-t", filetype);
  args.push("-e", pattern, sourceRoot);

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const proc = spawn("rg", args, { stdio: ["ignore", "pipe", "pipe"] });
    proc.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    proc.on("error", (err) => {
      resolve(`ERROR: failed to spawn ripgrep: ${err.message}`);
    });
    proc.on("close", (code) => {
      if (code === 1) {
        resolve(`(no matches for /${pattern}/${filetype ? ` in *.${filetype}` : ""})`);
        return;
      }
      if (code !== 0 && code !== null) {
        resolve(`ERROR: ripgrep exit ${code}: ${stderr.trim()}`);
        return;
      }
      // Strip the absolute prefix to keep paths short.
      const prefix = sourceRoot.endsWith(sep) ? sourceRoot : sourceRoot + sep;
      const lines = stdout.split("\n").filter((l) => l.length > 0);
      const trimmed = lines
        .map((l) => l.replace(prefix, ""))
        .slice(0, SEARCH_LINE_CAP)
        .join("\n");
      const more =
        lines.length > SEARCH_LINE_CAP
          ? `\n… ${lines.length - SEARCH_LINE_CAP} more matches truncated. Refine pattern.`
          : "";
      const out = trimmed + more;
      resolve(
        out.length > SEARCH_OUTPUT_CAP
          ? out.slice(0, SEARCH_OUTPUT_CAP) + "\n… [truncated]"
          : out,
      );
    });
  });
}

const READ_DEFAULT_LINES = 200;
const READ_MAX_LINES = 400;

/** Read a file inside the source root, optionally a slice. */
async function readSourceFile(
  rawPath: string,
  sourceRoot: string,
  lineStart: number | undefined,
  lineCount: number | undefined,
): Promise<string> {
  // Path-traversal guard: resolve and ensure it stays inside sourceRoot.
  const abs = resolvePath(sourceRoot, rawPath);
  const rootAbs = resolvePath(sourceRoot);
  const rootWithSep = rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep;
  if (abs !== rootAbs && !abs.startsWith(rootWithSep)) {
    return `ERROR: path '${rawPath}' resolves outside the source root.`;
  }

  let content: string;
  try {
    content = await readFile(abs, "utf8");
  } catch (err) {
    return `ERROR: ${(err as NodeJS.ErrnoException).code ?? "read failed"}: ${rawPath}`;
  }

  const allLines = content.split("\n");
  const start = Math.max(1, lineStart ?? 1);
  const count = Math.min(READ_MAX_LINES, lineCount ?? READ_DEFAULT_LINES);
  const slice = allLines.slice(start - 1, start - 1 + count);
  const header =
    `// ${rawPath}` +
    (allLines.length > slice.length
      ? ` (lines ${start}–${start + slice.length - 1} of ${allLines.length})`
      : "");
  return `${header}\n${slice
    .map((l, i) => `${String(start + i).padStart(4, " ")}  ${l}`)
    .join("\n")}`;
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
    const status = err.status ?? 0;
    if (status === 429) {
      // Anthropic rate limit. retry-after is on the response headers.
      const ra = (err.headers?.["retry-after"] as string | undefined) ?? "";
      const retryAfterSeconds = ra ? Number(ra) : undefined;
      return Errors.llmRateLimit(retryAfterSeconds);
    }
    if (status === 401 || status === 403) {
      return new DemoPilotError({
        code: "LLM_AUTH",
        userMessage:
          "Anthropic API auth failed. Check ANTHROPIC_API_KEY in your environment.",
        retryHint: "manual",
        cause: err,
      });
    }
    if (status === 400 || status === 422) {
      // Bad request — usually a request-shape issue (malformed messages
      // array, oversized payload, etc.). Surface the actual API message
      // so the user can see what's wrong instead of a generic
      // "couldn't reach Anthropic" red herring.
      const apiMessage = extractApiMessage(err) ?? err.message;
      return new DemoPilotError({
        code: "LLM_MALFORMED_RESPONSE",
        userMessage: `Anthropic rejected the request (${status}): ${apiMessage}`,
        retryHint: "manual",
        context: { status, apiMessage },
        cause: err,
      });
    }
    if (status >= 500 || status === 0) {
      return Errors.llmUnavailable("Anthropic", err);
    }
    // Any other 4xx — also expose the message rather than masking it.
    const apiMessage = extractApiMessage(err) ?? err.message;
    return new DemoPilotError({
      code: "LLM_UNAVAILABLE",
      userMessage: `Anthropic returned ${status}: ${apiMessage}`,
      retryHint: "manual",
      context: { provider: "Anthropic", status, apiMessage },
      cause: err,
    });
  }
  // Genuine network failures — connection refused, DNS, timeouts, etc.
  // Include the underlying message so "couldn't reach" doesn't hide
  // the actual cause.
  const message = err instanceof Error ? err.message : String(err);
  return new DemoPilotError({
    code: "LLM_UNAVAILABLE",
    userMessage: `Couldn't reach Anthropic: ${message}`,
    retryHint: "manual",
    context: { provider: "Anthropic", message },
    ...(err instanceof Error && { cause: err }),
  });
}

/** Pull the human-readable message out of an Anthropic APIError body. */
function extractApiMessage(err: InstanceType<typeof Anthropic.APIError>): string | undefined {
  const body = (err as { error?: unknown }).error;
  if (body && typeof body === "object") {
    const inner = (body as { error?: { message?: string } }).error;
    if (inner && typeof inner.message === "string") return inner.message;
    const msg = (body as { message?: string }).message;
    if (typeof msg === "string") return msg;
  }
  return undefined;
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

// Structured error taxonomy. Single source of truth for daemon, orchestrator,
// cinematographer, ffmpeg pipeline, profile manager, and extension side panel.
//
// Eng review decision 2A: every error has a code, user-facing message, and
// retry hint. Side panel renders userMessage + retry button if retryHint is
// "manual". Errors serialize over HTTP via toJSON.

export type ErrorCode =
  // LLM
  | "LLM_RATE_LIMIT"
  | "LLM_UNAVAILABLE"
  | "LLM_AUTH"
  | "LLM_MALFORMED_RESPONSE"
  | "NO_LLM_AVAILABLE"
  // Playwright / browser
  | "PLAYWRIGHT_TIMEOUT"
  | "PLAYWRIGHT_LAUNCH_FAILED"
  | "SELECTOR_NOT_FOUND"
  | "PAGE_NAVIGATION_INTERRUPTED"
  | "UNSUPPORTED_ACTION"
  // Auth / profile
  | "PROFILE_LOCKED"
  | "PROFILE_CORRUPT"
  | "LOGIN_TIMEOUT"
  | "LOGIN_ABORTED"
  | "COOKIE_EXPIRED"
  // Encoding
  | "FFMPEG_FAILED"
  | "FFMPEG_NOT_FOUND"
  // Daemon / IPC
  | "DAEMON_DISCONNECTED"
  | "NATIVE_HOST_MISSING"
  | "DNS_REBINDING_BLOCKED"
  | "INVALID_SECRET"
  | "INVALID_ORIGIN"
  // Resource
  | "DISK_FULL"
  | "NETWORK_UNAVAILABLE"
  // Generic fallback
  | "UNKNOWN";

export type RetryHint = "auto" | "manual" | "never";

export interface DemoPilotErrorJSON {
  name: "DemoPilotError";
  code: ErrorCode;
  userMessage: string;
  retryHint: RetryHint;
  context?: Record<string, unknown>;
}

export class DemoPilotError extends Error {
  readonly code: ErrorCode;
  readonly userMessage: string;
  readonly retryHint: RetryHint;
  readonly context?: Record<string, unknown>;

  constructor(opts: {
    code: ErrorCode;
    userMessage: string;
    retryHint?: RetryHint;
    context?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(`[${opts.code}] ${opts.userMessage}`);
    this.name = "DemoPilotError";
    this.code = opts.code;
    this.userMessage = opts.userMessage;
    this.retryHint = opts.retryHint ?? "manual";
    this.context = opts.context;
    if (opts.cause !== undefined) {
      // Node 16.9+ supports Error cause; widen to any to set if unsupported.
      (this as unknown as { cause?: unknown }).cause = opts.cause;
    }
  }

  toJSON(): DemoPilotErrorJSON {
    return {
      name: "DemoPilotError",
      code: this.code,
      userMessage: this.userMessage,
      retryHint: this.retryHint,
      ...(this.context && { context: this.context }),
    };
  }

  static fromJSON(json: DemoPilotErrorJSON): DemoPilotError {
    return new DemoPilotError({
      code: json.code,
      userMessage: json.userMessage,
      retryHint: json.retryHint,
      context: json.context,
    });
  }

  static isDemoPilotError(value: unknown): value is DemoPilotError {
    return (
      value instanceof Error &&
      (value as DemoPilotError).name === "DemoPilotError"
    );
  }
}

/**
 * Pre-built error constructors for common cases. Keeps userMessage strings
 * consistent across the codebase.
 */
export const Errors = {
  llmRateLimit(retryAfterSeconds?: number): DemoPilotError {
    return new DemoPilotError({
      code: "LLM_RATE_LIMIT",
      userMessage: retryAfterSeconds
        ? `Rate limited by your LLM provider. Retrying in ${retryAfterSeconds}s…`
        : "Rate limited by your LLM provider. Retrying…",
      retryHint: "auto",
      context: retryAfterSeconds ? { retryAfterSeconds } : undefined,
    });
  },

  llmUnavailable(provider: string, cause?: unknown): DemoPilotError {
    return new DemoPilotError({
      code: "LLM_UNAVAILABLE",
      userMessage: `Couldn't reach ${provider}. Check your network and try again.`,
      retryHint: "manual",
      context: { provider },
      cause,
    });
  },

  selectorNotFound(selector: string, stepIndex: number): DemoPilotError {
    return new DemoPilotError({
      code: "SELECTOR_NOT_FOUND",
      userMessage: `Step ${stepIndex + 1}: couldn't find "${selector}". The page may have changed.`,
      retryHint: "manual",
      context: { selector, stepIndex },
    });
  },

  loginTimeout(domain: string, waitedSeconds: number): DemoPilotError {
    return new DemoPilotError({
      code: "LOGIN_TIMEOUT",
      userMessage: `Login to ${domain} took longer than expected. Try again when ready.`,
      retryHint: "manual",
      context: { domain, waitedSeconds },
    });
  },

  profileLocked(): DemoPilotError {
    return new DemoPilotError({
      code: "PROFILE_LOCKED",
      userMessage: "Another demo is already running. Wait for it to finish.",
      retryHint: "manual",
    });
  },

  ffmpegFailed(stderr: string, partialVideoPath?: string): DemoPilotError {
    return new DemoPilotError({
      code: "FFMPEG_FAILED",
      userMessage: partialVideoPath
        ? `Encoding failed. Partial video preserved at ${partialVideoPath}.`
        : "Encoding failed. See logs for details.",
      retryHint: "manual",
      context: { stderr, partialVideoPath },
    });
  },

  invalidSecret(): DemoPilotError {
    return new DemoPilotError({
      code: "INVALID_SECRET",
      userMessage: "Authentication failed.",
      retryHint: "never",
    });
  },

  invalidOrigin(origin: string): DemoPilotError {
    return new DemoPilotError({
      code: "INVALID_ORIGIN",
      userMessage: "Request blocked.",
      retryHint: "never",
      context: { origin },
    });
  },

  dnsRebindingBlocked(host: string): DemoPilotError {
    return new DemoPilotError({
      code: "DNS_REBINDING_BLOCKED",
      userMessage: "Request blocked (DNS rebinding defense).",
      retryHint: "never",
      context: { host },
    });
  },

  ffmpegNotFound(): DemoPilotError {
    return new DemoPilotError({
      code: "FFMPEG_NOT_FOUND",
      userMessage: "ffmpeg binary missing. Reinstall the demopilot package.",
      retryHint: "manual",
    });
  },
};

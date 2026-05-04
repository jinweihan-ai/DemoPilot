// Shared utilities used by both the extension (writer) and CLI (reader/replayer).

const SECRET_PARAM_RE = /^(token|session|key|sessionid|access_token|refresh_token|api[_-]?key|auth|jwt|secret)$/i;

/**
 * Scrub known token-shaped query parameters from a URL.
 * Used by the extension at recording time to prevent secret leakage in
 * exported JSON. Path + non-secret params are preserved.
 *
 * Eng review decision 1B.
 */
export function scrubUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // Not a parseable URL (e.g. relative or malformed). Return as-is.
    return rawUrl;
  }

  const keep = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (SECRET_PARAM_RE.test(name)) continue;
    keep.append(name, value);
  }
  url.search = keep.toString();

  // Note: URL fragment (#access_token=…) is not scrubbed in v1.
  // OAuth callbacks via fragment are deferred (see TODOS.md / open question 5).
  return url.toString();
}

/**
 * Detect whether two URL strings are same-origin.
 * Used by the recorder to flag off-domain navigation per eng review 1D
 * (single-domain v1).
 */
export function isSameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Compute milliseconds between two timestamps, clamped to non-negative.
 * Used to populate the per-step `delay` field captured at recording time
 * (CEO review decision 6D — timing capture in v1).
 */
export function elapsedMs(prevTimestamp: number | null, now: number): number {
  if (prevTimestamp == null) return 0;
  const delta = now - prevTimestamp;
  return delta < 0 ? 0 : Math.round(delta);
}

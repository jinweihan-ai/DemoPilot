// Dedicated DemoPilot Chrome profile manager.
//
// Eng review decisions:
//   - Auth: Playwright userDataDir at ~/.demopilot/profile (NOT cookie export)
//   - Lock file at ~/.demopilot/profile/.demopilot.lock prevents concurrent runs
//   - Stale lock auto-expires after 60min (covers crashed previous run)
//   - First-time login: pre-flight headed Chrome, poll for auth marker (1D)
//
// The profile is created on first use via Playwright's launchPersistentContext.

import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PROFILE_DIR = join(homedir(), ".demopilot", "profile");
export const LOCK_FILE_NAME = ".demopilot.lock";
export const STALE_LOCK_MS = 60 * 60 * 1000; // 60 minutes

export interface ProfileLock {
  /** Path to the lock file held. */
  path: string;
  /** Release the lock. Idempotent. */
  release(): Promise<void>;
}

/**
 * Acquire an exclusive lock on the profile directory. Atomic via
 * fs.writeFile with `flag: "wx"` (exclusive create). If the lock exists,
 * checks age — if older than STALE_LOCK_MS, treats as stale and takes over.
 *
 * Throws DemoPilotError PROFILE_LOCKED if a fresh lock is held.
 *
 * TODO Day 1: implement.
 */
export async function acquireLock(profileDir: string): Promise<ProfileLock> {
  // TODO Day 1: implement
  throw new Error("acquireLock not yet implemented");
  void profileDir;
}

/**
 * Check whether the dedicated profile is logged into the given domain.
 * Heuristic: any cookie present for the domain that is NOT a `__Host-` /
 * `__Secure-` first-visit cookie.
 *
 * Used by the orchestrator before each demo run to decide whether to
 * launch headed (for login) or headless (for replay).
 *
 * TODO Day 1: implement using Playwright context.cookies(domain).
 */
export async function isLoggedIn(
  profileDir: string,
  domain: string,
): Promise<boolean> {
  // TODO Day 1: implement
  throw new Error("isLoggedIn not yet implemented");
  void profileDir;
  void domain;
}

/**
 * Pre-flight headed login flow per eng review 1D.
 *
 * 1. Launch Chrome headed at the target URL using the dedicated profile.
 * 2. Poll every 1s for an authenticated marker:
 *      - URL no longer matches /login|/signin|/sign-in|/auth/... patterns
 *      - At least one cookie present for the domain
 * 3. On marker detected: close the headed window, return success.
 * 4. On 5-minute timeout: close, throw DemoPilotError LOGIN_TIMEOUT.
 * 5. On user closing the window manually: throw DemoPilotError LOGIN_ABORTED.
 *
 * TODO Day 1-2: implement.
 */
export async function ensureLoggedIn(
  profileDir: string,
  targetUrl: string,
  options?: { timeoutMs?: number },
): Promise<void> {
  // TODO Day 1-2: implement
  throw new Error("ensureLoggedIn not yet implemented");
  void profileDir;
  void targetUrl;
  void options;
}

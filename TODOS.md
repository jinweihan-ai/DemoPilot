# DemoPilot TODOs

Items deferred from v1 plan-eng-review. Address when first user demand surfaces or when v1 ships.

## 1. Auth state expiration detection (deferred from 6A)

**What:** CLI detects when `--auth-file` cookies are expired and gives a clear error 'auth expired, re-export' instead of running replay that fails on the next selector.

**Why:** Replay against expired auth fails confusingly. The browser sees the Login screen, and the next click `text=My Profile` fails as 'selector not found'. Common occurrence after the auth file ages a few days.

**Pros:** Better UX when auth ages out (which it always does eventually).

**Cons:** Adds ~2-3 hours. Cookie expiration parsing is timezone-prone.

**Context:** Listed as critical gap in plan-eng-review failure mode table. Cookie objects in Playwright `storageState` have an `expires` field (Unix timestamp). Pre-launch check: if any cookie is expired, abort with clear message.

**Depends on:** v1 ships with `--auth-file` flag (decision 5D). When this TODO is implemented, the check belongs in `packages/cli/src/auth.ts`.

---

## 2. chrome.storage.local for cross-restart recording (deferred from 6B)

**What:** Switch step list persistence from `chrome.storage.session` to `chrome.storage.local`. Add a 'Resume recording?' UX in the popup when the user reopens with an unfinished recording.

**Why:** `chrome.storage.session` is wiped on browser restart. If a user records over multiple Chrome sessions (likely for long workflows), steps are lost silently. The plan currently has 'one recording, one session' as an implicit constraint.

**Pros:** No silent data loss on restart. Better long-recording UX.

**Cons:** Requires explicit 'resume vs new' UX decision in the popup. `chrome.storage.local` has a 5MB quota (still plenty for thousands of steps).

**Context:** Critical gap in failure mode table. Outside voice flagged this. v1 documents 'one recording per browser session' as a known limitation.

**Depends on:** Nothing. Can be tackled any time post-v1.

---

## 3. Bot detection workarounds (deferred from 6C)

**What:** CLI detects when the target site blocks Playwright (Cloudflare challenge page, Turnstile, distill.io fingerprint, etc.) and surfaces a clear error: 'this site blocks automated browsers; demos may fail'.

**Why:** Some target sites detect Playwright/Puppeteer and serve different content (CAPTCHAs, blank pages, infinite spinners). Replay just hangs and times out.

**Pros:** Clear failure mode. User can retry with `--headed` (visible browser) or use playwright-extra + stealth plugin.

**Cons:** ~1 day of work. Detection itself is heuristic and target sites can evade detection of detection.

**Context:** Most indie SaaS apps for indie hackers don't bot-detect. Cloudflare-protected sites and bank logins do. Document the gotcha in README so users know it's a known issue.

**Depends on:** Nothing. Implementation: add `playwright-extra` + `puppeteer-extra-plugin-stealth` if user opts in via `--stealth` flag.

---

## 4. GitHub Action for auto-regen on UI change (deferred from D7 / plan-ceo-review)

**What:** Ship a GitHub Action workflow that runs DemoPilot in CI when a PR is opened. Reads the project's `recording.json` files, runs replay against the deployed PR preview URL, posts the new MP4/HTML to the PR comment. Demos auto-update when UI changes.

**Why:** This is the strategic differentiator vs Loom/Tella/Supademo — they require humans to record, DemoPilot can replay deterministically. Auto-regen is the kind of capability that gets dev tool tweets and validates the "video as CI artifact" thesis.

**Pros:**
- Massive differentiator at v1.1 launch
- Architecture (CLI + DSL) supports it cleanly
- Justifies its own launch moment ("DemoPilot now updates demos automatically when you push code")
- Build-in-public flex: every PR demo is shareable content

**Cons:**
- 3-5 days of build (workflow + Docker image with Playwright + ffmpeg + DemoPilot CLI)
- Needs PR-preview URL conventions (Vercel, Netlify, custom)
- Doubles the testable surface (now CI runs + local runs)

**Context:** Deferred from /plan-ceo-review D7 because v1 needs to prove the core hypothesis (does auto-generated video work on TikTok?) before investing in CI integration. Once v1 has 100+ users, this becomes the v1.1 launch milestone.

**Depends on:** v1 shipping and proving format hypothesis. CLI is stable enough to run in CI (no interactive prompts, all flags from env vars).

**Effort estimate (CC+gstack adjusted):** Human team M → with CC: S. ~3 hours of active work.

**Priority:** P2 (post-launch differentiator).

---

## Tracking provenance

These TODOs were captured during /plan-eng-review on 2026-05-03 (TODOs 1-3) and /plan-ceo-review on 2026-05-03 (TODO 4). Outside voice findings contributed. The full plan review sessions are recorded in `~/.gstack/projects/DemoPilot/`.

# DemoPilot TODOs

Updated 2026-05-04 after the recorder→AI-driven pivot. Pre-pivot TODOs that no longer apply are marked INVALIDATED with the reason. The recorder snapshot lives at git tag `pre-pivot-recorder` if needed.

## ACTIVE — relevant to current architecture

### 1. GitHub Action for auto-regen on UI change (carries forward from pre-pivot, adapted)

**What:** Ship a GitHub Action workflow that runs DemoPilot in CI on PR open. Reads the project's stored prompts (`.demopilot/prompts.json` or similar), runs each prompt against the deployed PR preview, posts the resulting MP4 to the PR comment. Demos auto-update when the UI changes.

**Why:** Original v1.1 differentiator vs Loom/Tella/Supademo — they require humans to record. DemoPilot's AI-drive architecture makes auto-regen on PR a real capability and a build-in-public flex ("every PR gets a fresh demo").

**Pros:**
- Differentiator at v1.1 launch
- AI-drive architecture supports it cleanly (just `demopilot run` in CI with stored prompts)
- Demos that update themselves is genuinely novel

**Cons:**
- 3-5 days build (workflow + Docker image with Playwright + DemoPilot CLI + LLM key handling)
- Cost — every PR triggers LLM calls, can rack up bills

**Context:** Carries from pre-pivot TODO #4. Original concept used recorded JSON; new architecture uses stored prompts. Cleaner because prompts are durable across UI changes (a recorded JSON breaks when selectors change; a prompt like "demo the team-invite flow" is robust).

**Depends on:** v1 ships and AI-drive proves reliable enough to run unattended in CI.

**Effort estimate:** Human team M → with CC: S. ~3 hours active work for v1.1.

**Priority:** P2 (v1.1 launch material).

---

### 2. Bot detection workarounds (carries forward from pre-pivot)

**What:** Detect when target site blocks Playwright (Cloudflare challenge, Turnstile, fingerprint detection) and either error gracefully or apply stealth measures (`playwright-extra` + `puppeteer-extra-plugin-stealth`-equivalent).

**Why:** Some target sites detect Playwright via `navigator.webdriver`, CDP presence, font-rendering quirks, etc. Demo runs against these sites hang or show challenge pages instead of actual content.

**Pros:**
- Unblocks demos on Cloudflare-protected and bank-tier sites
- Often a single npm package + browser-launch flag

**Cons:**
- Cat-and-mouse with detection; stealth plugin maintenance is real
- Some sites consider stealth itself adversarial (terms-of-service issue)

**Context:** v1 ships with basic stealth (`navigator.webdriver` override + `--disable-blink-features=AutomationControlled` per design doc). v1.1 adds full stealth plugin if user demand surfaces.

**Depends on:** Nothing — can land any time post-v1.

**Effort estimate:** Human team S-M → with CC: S. ~2-4 hours.

**Priority:** P2.

---

### 3. Cookie expiration mid-demo detection (NEW from this eng review)

**What:** Detect when the dedicated profile's session cookie for the target domain has expired mid-demo. Currently demos against expired sessions fail confusingly (selector not found because page redirected to login).

**Why:** Profiles age. Cookies expire. A demo started against a stale profile fails partway through with "selector not found" instead of "your session expired, please re-log in."

**Pros:**
- Better UX on profile staleness
- Can trigger the pre-flight headed login flow on expired sessions

**Cons:**
- Cookie-expiration heuristic varies per domain
- Adds latency to every run (pre-flight cookie check)

**Context:** Eng review failure-mode table flagged this as a critical gap. v1 ships without detection; document the limitation. v1.1 adds cookie validity check at run start with fallback to pre-flight login flow.

**Depends on:** Nothing.

**Effort estimate:** Human team S → with CC: S. ~1-2 hours.

**Priority:** P2.

---

### 4. Inline video preview in side panel (NEW from this eng review)

**What:** v1 ships with a download link in the side panel after demo completion. v1.1 should add inline preview (video element rendered in side panel before download).

**Why:** Better feedback loop — user immediately sees if the demo is good before deciding to download or re-run with a different prompt.

**Pros:** Tighter iteration cycle; matches Loom/Tella UX expectations.

**Cons:** Side panel video controls + buffering UX work; Chrome extensions have limits on inline video sources (need `data:` URLs or extension-served URLs).

**Context:** Cut from v1 scope per eng review prior session (SSE → polling, inline preview → download link). Reasonable tradeoff for shipping v1; v1.1 should restore.

**Depends on:** v1 ships.

**Effort estimate:** Human team S → with CC: XS. ~30 minutes.

**Priority:** P3.

---

### 5. Cost reporting accuracy across providers (NEW from this eng review)

**What:** v1 displays estimated + actual cost per demo. The published API rates change. Need a small rate-config file (`packages/shared/src/llm-rates.ts`) that gets updated periodically. Optional automation: check published rate via API or scrape on each release.

**Why:** Stale rates show wrong costs to users → trust hit.

**Pros:** Maintains BYO-key transparency long-term.

**Cons:** Maintenance overhead.

**Context:** Eng review issue 4A added cost reporting. This TODO is the maintenance debt of that decision.

**Depends on:** v1 ships with cost reporting.

**Effort estimate:** Human team XS → with CC: XS. Update rates quarterly.

**Priority:** P3.

---

## INVALIDATED — pre-pivot TODOs no longer relevant

### ~~1. Auth state expiration detection~~ INVALIDATED 2026-05-04

**Original concern:** CLI detects expired `--auth-file` cookies before launching Playwright.

**Why invalidated:** The pivot dropped `--auth-file` (cookie export) entirely in favor of dedicated `~/.demopilot/profile`. The dedicated profile owns its own auth lifecycle. Mid-demo cookie expiration is a different concern, captured in active TODO #3 above.

---

### ~~2. chrome.storage.local for cross-restart recording~~ INVALIDATED 2026-05-04

**Original concern:** Step list lost when Chrome restarts mid-recording.

**Why invalidated:** No recording in the new architecture. AI drives the demo from a single instruction; no step list to persist. Concept doesn't apply.

---

## Tracking provenance

These TODOs were captured during /plan-eng-review on 2026-05-04 (post-pivot session). The pre-pivot recorder version is preserved at git tag `pre-pivot-recorder`. Original eng review for the recorder was on 2026-05-03; some items carried forward, some invalidated by the pivot. Full session record at `~/.gstack/projects/DemoPilot/`.

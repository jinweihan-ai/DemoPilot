# DemoPilot — Windows setup for May 17

End-to-end setup on a personal Windows laptop. Follow top to bottom.
60–90 minutes if nothing weird happens.

PowerShell is the recommended shell. (Not cmd. Not Git Bash.)

---

## 0. Prereqs (one-time, ~15 min)

Install these. Each has a Windows installer — no admin tricks needed.

| tool | install |
|---|---|
| **Node 22 LTS** | https://nodejs.org/en/download — pick the Windows Installer (.msi), let it add Node to PATH. |
| **Git for Windows** | https://git-scm.com/download/win — accept all defaults. |
| **ngrok** | https://download.ngrok.com/windows — download the .zip, extract to e.g. `C:\Users\<you>\tools\ngrok\`, add that folder to PATH (see step 6). |
| **Visual C++ Build Tools** (probably already installed) | If `pnpm install` fails on native modules, install [Build Tools for Visual Studio](https://visualstudio.microsoft.com/visual-cpp-build-tools/) → check "Desktop development with C++". |

Verify in PowerShell:
```powershell
node --version    # v22.x.x
npm --version     # 10.x.x
git --version     # 2.x.x
```

## 1. Push code from your Mac to GitHub (Mac side, one-time)

If you haven't already pushed your DemoPilot commits to GitHub:

```bash
# On Mac, in /Users/bytedance/DemoPilot:
git remote -v   # check if you have a remote
# If no remote yet:
git remote add origin https://github.com/<yourusername>/DemoPilot.git
git push -u origin main
```

If there's already a remote, just `git push`.

## 2. Clone + install (Windows, ~10 min)

```powershell
# Pick a workspace dir
cd $HOME
mkdir code
cd code

# Clone
git clone https://github.com/<yourusername>/DemoPilot.git
cd DemoPilot

# Install pnpm globally
npm install -g pnpm

# Install all deps (this also pulls Playwright's Chromium for Windows)
pnpm install

# Build the CLI
pnpm --filter demopilot build
```

Playwright downloads ~300MB of browser binaries during `pnpm install`. First run is slow.

## 3. Set environment variables (~5 min)

PowerShell's `setx` writes vars to your user environment. Set each, then **close and reopen PowerShell** so they load:

```powershell
setx SHOPIFY_STORE_DOMAIN "demopilot-test-store.myshopify.com"
setx SHOPIFY_ADMIN_TOKEN "shpat_..."        # the one from your Mac shell
setx ANTHROPIC_API_KEY "sk-ant-..."
setx OPENAI_API_KEY "sk-..."
setx AGENTPHONE_API_KEY "..."               # when configured
setx AGENTPHONE_FROM_NUMBER "+16693155849"
setx SHOPIFY_STOREFRONT_PASSWORD "Welcome!3156"
```

**Open a fresh PowerShell window**, then verify:

```powershell
echo $env:SHOPIFY_STORE_DOMAIN
echo $env:ANTHROPIC_API_KEY    # should print, but first 8 chars are enough — don't paste back to me
```

## 4. Verify Shopify connection (~2 min)

```powershell
cd $HOME\code\DemoPilot
node packages/cli/dist/shopify/smoke.js
```

Expected:
```
[smoke] Connecting to demopilot-test-store.myshopify.com...
[smoke] ✓ Product: "Walnut Wooden ID Tag"
[smoke] ✓ Found 1 order(s)
[smoke] All checks passed.
```

If smoke fails, the same fixes as the macOS doc apply (check token, scopes, seeder).

## 5. Unlock storefront + prewarm (~3 min)

```powershell
# Unlock saves the dev store's session cookie to ~/.demopilot/profile
# (which becomes C:\Users\<you>\.demopilot\profile on Windows — node's
# homedir() resolves this automatically).
node packages/cli/dist/shopify/unlock.js

# Prewarm renders the Q3 walkthrough on this machine, populates cache,
# and writes a backup mp4 to ~/demo-backups/.
node packages/cli/dist/agentphone/prewarm.js
```

Verify:
```powershell
# Cache exists:
type $HOME\.demopilot\answer-cache.json

# Backup mp4 exists:
ls $HOME\demo-backups\
```

The backup mp4 should be ~2-5MB. If you have media playback set up, double-click it to verify it looks right.

## 6. Add ngrok to PATH (if not done in step 0)

```powershell
# Replace path with where you extracted ngrok.exe
$ngrokDir = "$HOME\tools\ngrok"

# Add to user PATH permanently:
[Environment]::SetEnvironmentVariable(
  "Path",
  [Environment]::GetEnvironmentVariable("Path", "User") + ";$ngrokDir",
  "User"
)

# Close + reopen PowerShell, then verify:
ngrok version
```

Sign up at https://ngrok.com (free), grab your authtoken from the dashboard:

```powershell
ngrok config add-authtoken <your-token>
```

## 7. Run the full stack (~5 min)

Open **three PowerShell windows**.

**Window 1** — ngrok:
```powershell
ngrok http 7321
```

Copy the `Forwarding` URL like `https://abcd-12-34-56-78.ngrok-free.app`.

**Window 2** — server:
```powershell
cd $HOME\code\DemoPilot
node packages/cli/dist/cli.js serve --port 7321 --public-url https://abcd-12-34-56-78.ngrok-free.app
```

Wait for `[server] listening on...` line.

**Window 3** — test:
```powershell
# Healthz from your laptop (same machine, hits the public URL):
curl https://abcd-12-34-56-78.ngrok-free.app/healthz

# Should print: {"ok":true}

# Now a real-ish webhook POST:
curl -X POST https://abcd-12-34-56-78.ngrok-free.app/test-call `
  -H "Content-Type: application/json" `
  -d '{\"event\":\"call.transcript\",\"from\":\"+16695551234\",\"transcript\":\"Do you have the walnut wooden ID tag in stock?\"}'
```

Note the PowerShell line-continuation is `` ` `` not `\`, and JSON quotes need escaping.

If all three windows show activity (ngrok shows request, server logs the webhook, curl prints JSON), you're set.

## 8. Configure AgentPhone

Same as the Mac process — see `docs/AGENTPHONE_SETUP.md`. Webhook URL: `https://abcd-12-34-56-78.ngrok-free.app/webhook`.

If you have ngrok Pro, use a reserved subdomain so AgentPhone's URL doesn't need to be updated each restart.

## 9. Make one real phone call

Dial **+1 669-315-5849** from any phone. Say: "Do you have the walnut wooden ID tag in stock?"

Watch Window 2 (server) for the `[server] webhook: ...` line. Watch your SMS inbox for the response.

If it works → you're stage-ready.

## 10. Day-of stage checklist (Windows version)

Morning of May 17:

- [ ] Plug Windows laptop in. Disable sleep (Settings → System → Power → Screen off / Sleep → "Never" while plugged in).
- [ ] Window 1: `ngrok http 7321` — copy URL
- [ ] Window 2: `node ...\serve --public-url <url>` — server up
- [ ] Update AgentPhone dashboard webhook URL if changed (free ngrok rotates per restart)
- [ ] Window 3: `node packages/cli/dist/agentphone/prewarm.js` — populates cache + backups against the new URL
- [ ] Run `curl <url>/healthz` to confirm from outside the laptop
- [ ] Dial the demo number once from your phone — confirm SMS arrives
- [ ] Open `~\demo-backups\personalize-walnut-id-tag.mp4` to verify the offline fallback is in place
- [ ] Don't touch anything until stage time

## Windows gotchas

| issue | fix |
|---|---|
| `pnpm install` fails on native modules | Install Visual C++ Build Tools (from prereqs section) |
| `setx` value contains `%` or `&` | Wrap in single quotes: `setx FOO 'value with %' ` — or just don't use those chars |
| ngrok URL changes after restart and you forgot to update AgentPhone | Free tier rotation is the friction. ngrok Pro ($10/mo) gives stable subdomain. |
| "Execution of scripts is disabled on this system" when running PowerShell scripts | One-time: `Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser` |
| Cache says it loaded 0 entries but you ran prewarm | Cache lives at `$HOME\.demopilot\answer-cache.json` — verify it exists with `Test-Path`. If empty, re-run prewarm. |
| Playwright says "Chromium not found" | `npx playwright install chromium` |

## What you can SKIP from the Mac docs

- The `say` voice (macOS-only). Always use `--voice-provider openai --voice nova` on Windows.
- Anything about Homebrew.
- The "no install" tunnel hacks (you don't need them — your laptop is yours).

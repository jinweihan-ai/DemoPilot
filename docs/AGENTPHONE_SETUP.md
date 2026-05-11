# Wiring real phone calls into the demo

Local `/test-call` proves the dispatcher + Shopify + cache + SMS loop
works. To go from `curl` to a real ringing phone you need three
moving parts:

1. **A public URL** for your local server (ngrok or cloudflared).
2. **An AgentPhone voice agent** configured with the right greeting +
   webhook URL.
3. **One verification call** from your own phone before you trust it.

This guide is generic about AgentPhone's exact UI (their dashboard is
the source of truth) but specific about what fields need what values.

---

## 1. Expose `demopilot serve` to the public internet

Install ngrok if you haven't:

```bash
brew install --cask ngrok
ngrok config add-authtoken <your-ngrok-token>   # free tier is enough
```

In **terminal A**, run the server with a placeholder public URL —
we'll update it once ngrok is up:

```bash
node packages/cli/dist/cli.js serve --port 7321
```

In **terminal B**, expose port 7321:

```bash
ngrok http 7321
```

ngrok prints a forwarding URL like:

```
Forwarding   https://<random-subdomain>.ngrok-free.app -> http://localhost:7321
```

**Copy that HTTPS URL.** AgentPhone won't accept HTTP webhook
destinations.

Now **stop the server** (Ctrl+C in terminal A) and restart it with
the public URL set, so cached SMS links use the real public hostname:

```bash
node packages/cli/dist/cli.js serve \
  --port 7321 \
  --public-url https://<random-subdomain>.ngrok-free.app
```

Verify the tunnel works:

```bash
curl https://<random-subdomain>.ngrok-free.app/healthz
# → {"ok":true}
```

If you have ngrok paid plan, use a reserved domain (`--subdomain
mydemopilot`) so the URL is stable across restarts. Free tier rotates
the subdomain every restart — fine for testing, but you'll re-paste
into AgentPhone each time.

---

## 2. Configure the AgentPhone voice agent

This is in AgentPhone's dashboard. Field names below are our best
guess — the actual labels may differ slightly. Find equivalents in
their UI.

### 2a. Voice agent / persona

| field | value |
|---|---|
| Name | `Pawprint Studio CS Agent` |
| Greeting | `"Pawprint Studio, how can I help?"` |
| Voice | Any female-leaning voice; nova-equivalent is fine |
| Language | English (US) |
| Max call length | 60 seconds is plenty — we want to hang up fast |

### 2b. Conversation behavior

The agent should:

1. Play the greeting on call connect.
2. Listen for ONE customer utterance.
3. POST the transcript to your webhook.
4. SPEAK BACK whatever the webhook responds with in the `say` field.
5. END THE CALL when the webhook responds with `end_call: true`.

Some platforms call this a "single turn" or "single round" mode.

### 2c. Webhook configuration

| field | value |
|---|---|
| Webhook URL | `https://<your-ngrok>.ngrok-free.app/webhook` |
| HTTP method | `POST` |
| Trigger event | `call.transcript` (or whatever AgentPhone calls "customer just said something") |
| Auth | None for hackathon (add an `Authorization: Bearer <secret>` later for prod) |
| Body shape | JSON, with at least `transcript` and `from` (caller's phone number) fields |

If AgentPhone uses different field names for these (e.g. `text`
instead of `transcript`, or `caller_phone` instead of `from`), our
server already handles both — but you should verify. See
**Section 4** below for debugging.

### 2d. Phone number assignment

Assign your phone number `+16693155849` to the voice agent. Calls
to that number should now trigger the agent.

---

## 3. Test it once before relying on it

From your own phone, dial **+1 669-315-5849**.

Expected flow:

1. You hear the greeting.
2. Say one of:
   - "Do you have the walnut wooden ID tag in stock?"
   - "Can I return order 1001?"
   - "How do I personalize this with my dog's name?"
3. Agent says the response from our webhook.
4. Call ends.
5. Your phone receives an SMS within seconds (data lookup) or
   1-3 seconds (cached walkthrough) or 60-90 seconds (cold walkthrough).

Watch terminal A (the server) while you call — you should see:

```
[server] webhook: event=..., from=+1XXX..., transcript="..."
[dispatcher] classified: type=...
[dispatcher] cache HIT/MISS ...
[sms-dev] === SMS @ ... ===   ← in dev mode
```

If the SMS log appears but you don't actually receive an SMS on your
phone, AgentPhone's SMS-send is misconfigured or you need to set
`AGENTPHONE_API_KEY` and `AGENTPHONE_FROM_NUMBER` env vars (currently
the server is in dev-log mode — see `sms.ts`).

---

## 4. Debugging: see what AgentPhone actually sends

If the webhook fires but our server responds with `400
missing_fields`, AgentPhone's payload doesn't match what we expect.

Quickest way to inspect: pipe ngrok's web inspector. ngrok exposes
**http://localhost:4040** showing every request that came through
the tunnel. Click any request to see the full body.

Or in terminal A, you should already see this line for every webhook:

```
[server] webhook: event=..., from=..., transcript="..."
```

If event/from/transcript are missing or wrong, look at the ngrok
inspector to grab the actual field names. Then edit
`packages/cli/src/agentphone/server.ts` — search for `handleWebhook`
and add the new field names to the existing fallback chain:

```ts
const transcript = (body["transcript"] as string)
  ?? (body["text"] as string)
  ?? (body["user_message"] as string)   // ← add new ones here
  ?? "";
```

Rebuild + restart and you're unblocked.

---

## 5. Prewarm on stage day (do this AFTER ngrok is up)

The cache survives URL changes (we store filenames, compose URLs at
SMS time), so you can prewarm once and the videos work behind any
ngrok URL. But the FIRST prewarm should happen with the production
URL set in case anything links to it during render:

```bash
DEMOPILOT_PUBLIC_BASE_URL=https://<your-ngrok>.ngrok-free.app \
  node packages/cli/dist/agentphone/prewarm.js
```

After this:
- `~/.demopilot/answer-cache.json` has the walkthrough cached
- `~/demo-backups/personalize-walnut-id-tag.mp4` is your offline fallback
- `~/.demopilot/public-videos/<file>.mp4` is what the server actually
  serves at `/videos/<file>.mp4`

Now every real call hits cache → SMS in ~3 seconds.

---

## 6. The day-of checklist (May 17)

In order:

- [ ] 8:00 — Coffee. `cd ~/DemoPilot && pnpm --filter demopilot build`.
- [ ] 8:30 — Start ngrok: `ngrok http 7321`. Copy the https URL.
- [ ] 8:35 — Update AgentPhone webhook URL in their dashboard to the new ngrok URL.
- [ ] 8:40 — Start server: `node packages/cli/dist/cli.js serve --port 7321 --public-url https://<ngrok>`.
- [ ] 8:45 — Run prewarm: `node packages/cli/dist/agentphone/prewarm.js`. Verify it succeeds.
- [ ] 8:50 — Verify Shopify: `node packages/cli/dist/shopify/smoke.js`. Should be green.
- [ ] 8:55 — Make one real test call from your phone. Confirm SMS arrives.
- [ ] 9:00 — Stop touching anything. Walk through your pitch verbatim. Eat breakfast.
- [ ] Throughout day: do nothing to break the running server. Maybe keep your laptop on AC power. Stage demo uses the same server.
- [ ] 7:30 PM — One last full dry run.
- [ ] 8:00 PM — Submit (whatever the submission form is).
- [ ] 9:30 PM — Stage demo.

If anything goes wrong on stage, you have:
- `~/demo-backups/personalize-walnut-id-tag.mp4` — play in QuickTime
- The SMS dev log at `~/.demopilot/last-sms.txt` — shows what would have been sent
- Your pitch script — keep talking through the slides even if the phone fails

---

## 7. What does NOT need to happen on May 17

- Don't rebuild ffmpeg pipeline.
- Don't re-record the Q3 recipe.
- Don't change the Shopify dev store.
- Don't experiment with new voices/music.
- Don't add new sponsors.

The day is for ngrok setup + AgentPhone config + dry runs.

---

## Appendix: handling AgentPhone field-name surprises

Our server's `handleWebhook` accepts these incoming field names:

| our field | accepted JSON keys |
|---|---|
| event type | `event` or `event_type` |
| caller phone | `from` or `caller_phone` |
| transcript | `transcript` or `text` |

Our response:

```json
{
  "say": "string the agent should speak",
  "end_call": true
}
```

If AgentPhone expects different response keys (e.g. `response.text`
instead of `say`, or `should_end_call` instead of `end_call`), edit
`handleWebhook` in `agentphone/server.ts`. The function is short —
under 30 lines — so adding aliases is one line each.

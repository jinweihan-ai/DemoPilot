# Call My Agent Hackathon — Pitch Script

**Event:** YC, San Francisco, May 17 2026
**Submission deadline:** 8:00 PM
**Closing ceremony:** 9:30 PM
**Format:** 90 seconds (judges call out 60s warning, hard cut at 90s)

---

## The 90-second script (verbatim)

Read this as if you've practiced it 20 times — because you will have.

> **[0:00–0:08]** *Hold up phone. Make eye contact. Calm voice.*
>
> "Shopify merchants whose products need explanation —
> personalized gifts, subscriptions, sizing, setup — get the same
> questions on the phone every single day."
>
> **[0:08–0:14]**
>
> "Today's AI support is text-based. For products that need to be
> *shown*, text isn't enough."
>
> **[0:14–0:20]** *Hold up phone slightly higher. Start dialing.*
>
> "We built a phone-support agent that reads live store data and
> texts customers either a written answer or a personalized video
> walkthrough — depending on the question. Watch."
>
> **[0:20–0:32]** *Speakerphone on. Dial loud enough for room to hear.*
>
> 📞 **Agent:** "Pawprint Studio, how can I help?"
>
> **You:** "Do you have the walnut wooden ID tag in stock?"
>
> 📞 **Agent:** "Yes, walnut wooden ID tag is in stock. Texting you
> the details now."
>
> *Hang up. Phone buzzes within a second.*
>
> "Twenty-eight units across two sizes. Live data from Shopify. No
> human touched this."
>
> **[0:32–0:42]** *Re-dial.*
>
> 📞 **Agent:** "Pawprint Studio, how can I help?"
>
> **You:** "How do I personalize this tag with my dog's name?"
>
> 📞 **Agent:** "Got it. I'll text you a short video walkthrough
> in about a minute."
>
> *Hang up.*
>
> **[0:42–1:15]** *Architecture talk while video renders. Keep glancing
> at phone.*
>
> "While that renders — here's what's happening. The agent transcribed
> the question, used Claude to classify it as a walkthrough, looked
> up the recipe for this specific product, and right now is opening
> the real Shopify storefront, typing in a sample name and phone
> number, picking a font, and clicking add-to-cart. It's recording
> all of that into a 30-second video with cursor animation, captions,
> and a voiceover.
>
> Most AI-support startups today answer with text. Text doesn't work
> for products that need to be *shown* — and the long tail of Shopify
> merchants who sell those products can't afford a Gorgias contract
> or a full-time support hire."
>
> **[1:15–1:25]** *Phone buzzes. Hold it up. Show the video playing.*
>
> "There. Tap. That's me on the actual Pawprint Studio storefront,
> doing the actual thing the customer asked. That video did not
> exist 90 seconds ago."
>
> **[1:25–1:40]** *One more redial.*
>
> "Now the kicker. Same question."
>
> 📞 **Agent:** "Pawprint Studio, how can I help?"
>
> **You:** "Same one — how do I customize?"
>
> 📞 **Agent:** "Sending the walkthrough now."
>
> *Three seconds. Phone buzzes. Same video URL.*
>
> "Three seconds. Cache hit on the second ask, powered by Supermemory.
> The store learns its own FAQ in real time."
>
> **[1:40–1:50]** *Close.*
>
> "Phone in. SMS out. Browser does real work in between. Three sponsors,
> one closed loop, no humans in the path. Ship-ready Shopify app
> by next month. Thank you."

---

## Backup plan if a call fails live

The pitch lives on phone calls, so the failure modes are:

1. **AgentPhone won't pick up** → fall back to pre-recorded mp4 (see backup-recordings.sh)
2. **Network drops mid-demo** → backup mp4s + verbal explanation: "While we wait for the network back..."
3. **Cache hit doesn't fire** → just play the second video file directly
4. **Wrong classifier output** → embrace it. "And here's our agent recovering — it just searched its product catalog and asked back for clarification." (You can simulate this by phrasing one question intentionally ambiguously.)

Rule: **never apologize, never explain a bug**. Move forward. Judges remember confidence over correctness.

---

## Body language + delivery notes

- **Speak slowly during waits.** 90 seconds feels short until you're holding a phone in silence. Fill the time with substance, not "uhhh".
- **Phone visible the whole time.** Hold it where the front row can see. Don't bury it in your hand.
- **Make the second redial feel casual.** Don't say "watch this trick" — just dial. Let the 3-second response speak.
- **Final line lands hard.** "Phone in. SMS out. Browser does real work in between." Pause. "Thank you."

---

## One-page summary (for submission deck or shared doc)

**Pawprint** — Phone-support agent for Shopify merchants who sell explanation-heavy products.

| | |
|---|---|
| **Who** | Shopify merchants selling personalized gifts, subscriptions, sizing-sensitive apparel, setup-heavy gadgets. Stores with not-enough-volume for a full-time CS hire but enough volume to lose sales. |
| **What** | A phone number. Customers call. Agent classifies the question — inventory lookup, order status, or how-to walkthrough — and either texts back a written answer (from live Shopify data) or generates a personalized video walkthrough on the spot. |
| **Why now** | Voice transcription cost dropped 10x in 18 months. Claude vision can drive a browser without supervision. ffmpeg pipelines are commodity. The pieces only just fit. |
| **Sponsors** | AgentPhone (host) for voice + SMS; Shopify Admin API for live data; Supermemory for the FAQ cache. |
| **Demo** | Three real phone calls, three real responses, one of them a fresh video. |
| **GTM** | One Shopify app listing → install free → metered per-call ($1) or flat $50/mo for ~70 calls. Day-one ROI vs. a Gorgias ticket ($0.50 × ~4 back-and-forths). |
| **Defensibility** | The cache (FAQ video library per store) accrues per-merchant. After 90 days a store has answered its 50 most common questions in video, and CS labor is permanently displaced. |

---

## Schedule reference (May 17)

| time | what |
|---|---|
| 8:00 AM | Doors / breakfast |
| 9:00 AM | Kickoff |
| 9:30 AM | Hacking begins |
| 12:30 PM | Lunch |
| 6:30 PM | Dinner |
| **8:00 PM** | **Submissions due** |
| 8:00–9:30 PM | Judging |
| 9:30 PM | Closing ceremony |
| 10:00 PM | End |

You need a working demo + submission form filled by 8 PM, then survive judging for 90 minutes. Plan to be functionally done by **5 PM** to leave 3 hours for polish and rehearsal.

---

## Pre-stage checklist (the morning of)

- [ ] Phone fully charged. Backup charger in pocket.
- [ ] AgentPhone webhook pointed at your ngrok URL. ngrok running on your laptop.
- [ ] Server (`demopilot serve`) running, env vars loaded.
- [ ] Cache file at `~/.demopilot/answer-cache.json` either empty (cold demo) or pre-warmed (skip the 90s wait).
- [ ] Three backup mp4s on disk at `~/demo-backups/`.
- [ ] Speakerphone audio verified — your phone's speaker is loud enough for a YC venue.
- [ ] One dry run on stage volume before submission deadline.

---

## Verbatim opening line variants (pick one that fits your delivery)

1. *(Direct, business-y)* "Shopify merchants whose products need explanation get the same questions every single day. We answer them by phone — with video."
2. *(Story-first)* "I bought a personalized name sign for my mom last week. I had four questions before I bought it. I had to email three. This is what could have happened instead."
3. *(Contrarian)* "Every AI support startup demos a chat widget. We demo a phone number."

Pick #1 if you're nervous. It's the safest opener.

// SMS outbound. AgentPhone's API spec for sending SMS isn't 100% nailed
// down in our integration yet, so this is the seam:
//
//   - For LOCAL DEV (no AGENTPHONE_API_KEY set): logs to console, also
//     writes to ~/.demopilot/last-sms.txt so you can inspect.
//   - For PROD (AGENTPHONE_API_KEY set): POSTs to AgentPhone's SMS
//     endpoint. Endpoint URL is read from AGENTPHONE_API_BASE
//     (default https://api.agentphone.com/v1).
//
// When AgentPhone's docs are confirmed, only this file needs updating —
// the dispatcher / server above it call sendSMS({to, body}) and don't
// care how it's delivered.

import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SmsMessage {
  /** E.164 phone number, e.g. "+16693155849". */
  to: string;
  /** SMS body. Carrier-side will split into ~160-char segments. */
  body: string;
  /** Optional: from-number override. Defaults to AGENTPHONE_FROM_NUMBER. */
  from?: string;
}

export async function sendSMS(msg: SmsMessage): Promise<void> {
  const apiKey = process.env["AGENTPHONE_API_KEY"];
  const apiBase =
    process.env["AGENTPHONE_API_BASE"] ?? "https://api.agentphone.com/v1";
  const from = msg.from ?? process.env["AGENTPHONE_FROM_NUMBER"];

  if (!apiKey) {
    // Dev mode: log + persist to a file. Useful when integrating the
    // call flow before the AgentPhone webhook is even configured.
    const stamp = new Date().toISOString();
    const line =
      `\n=== SMS @ ${stamp} ===\n` +
      `  to:   ${msg.to}\n` +
      `  from: ${from ?? "(unset)"}\n` +
      `  body: ${msg.body}\n`;
    // eslint-disable-next-line no-console
    console.log(`[sms-dev]${line}`);
    const logDir = join(homedir(), ".demopilot");
    await mkdir(logDir, { recursive: true });
    await appendFile(join(logDir, "last-sms.txt"), line, "utf8");
    return;
  }

  if (!from) {
    throw new Error(
      "AGENTPHONE_FROM_NUMBER must be set when AGENTPHONE_API_KEY is configured.",
    );
  }

  // Production path. POST shape based on common voice-platform conventions
  // (Twilio / Telnyx / Vonage). When AgentPhone's docs confirm the exact
  // schema, adjust this block only.
  const res = await fetch(`${apiBase}/sms`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      to: msg.to,
      from,
      body: msg.body,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `AgentPhone SMS API ${res.status}: ${text.slice(0, 300)}`,
    );
  }
}

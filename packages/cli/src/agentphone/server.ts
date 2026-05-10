// AgentPhone webhook server.
//
// Two endpoints:
//   POST /webhook     — receives call events from AgentPhone
//   GET  /videos/:f   — serves rendered mp4s (so AgentPhone SMS can
//                       link to them)
//   GET  /healthz     — liveness check
//
// Run: `node packages/cli/dist/cli.js serve --port 7321`
// Then expose with ngrok / cloudflared and configure AgentPhone's
// webhook to point at https://<tunnel>/webhook.
//
// Webhook payload — AgentPhone's exact schema isn't finalized in our
// integration yet, so the handler is defensive about the body shape.
// We expect (or fall back to) something like:
//   {
//     "event": "call.transcript" | "call.ended" | ...,
//     "call_id": "...",
//     "from": "+14155551234",         // caller's phone number
//     "transcript": "How do I...?",   // optional, on call.transcript
//   }
//
// Response (when AgentPhone asks "what next?"):
//   {
//     "say": "Texting you the answer now.",
//     "end_call": true
//   }

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, normalize, resolve as resolvePath } from "node:path";

import { AnswerCache } from "./cache.js";
import { Dispatcher } from "./dispatcher.js";
import { PUBLIC_VIDEO_DIR } from "./runner.js";
import { ShopifyAdminClient } from "../shopify/admin-client.js";

export interface ServerConfig {
  port: number;
  /** Public base URL that this server is reachable at (used for video
   *  links in SMS). Override with --public-url when behind ngrok. */
  publicBaseUrl?: string;
  /** Path to the questions.json for this merchant. */
  questionsJsonPath: string;
  /** Shopify env. */
  shopDomain: string;
  shopAdminToken: string;
  /** Path to the JSON file backing the answer cache. Defaults to
   *  ~/.demopilot/answer-cache.json. */
  cacheFilePath?: string;
  /** Optional render defaults forwarded to the dispatcher. */
  renderDefaults?: {
    format?: "youtube" | "tiktok";
    viewport?: string;
    voiceProvider?: "say" | "openai";
    voice?: string;
    musicPath?: string;
  };
}

export async function startServer(cfg: ServerConfig): Promise<void> {
  const publicBaseUrl =
    cfg.publicBaseUrl ?? `http://localhost:${cfg.port}`;
  const shopify = new ShopifyAdminClient({
    shopDomain: cfg.shopDomain,
    accessToken: cfg.shopAdminToken,
  });
  const cache = new AnswerCache(
    cfg.cacheFilePath ?? join(homedir(), ".demopilot", "answer-cache.json"),
  );
  await cache.load();
  const dispatcher = new Dispatcher({
    shopify,
    storeDomain: cfg.shopDomain,
    publicBaseUrl,
    questionsJsonPath: cfg.questionsJsonPath,
    cache,
    ...(cfg.renderDefaults && { renderDefaults: cfg.renderDefaults }),
  });

  const server = createServer(async (req, res) => {
    try {
      await route(req, res, dispatcher);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[server] unhandled error:`, err);
      sendJson(res, 500, { error: "internal_error" });
    }
  });

  await new Promise<void>((r) => server.listen(cfg.port, r));
  // eslint-disable-next-line no-console
  console.log(
    `[server] listening on http://localhost:${cfg.port} (public: ${publicBaseUrl})`,
  );
  // eslint-disable-next-line no-console
  console.log(`[server] endpoints:`);
  // eslint-disable-next-line no-console
  console.log(`  POST  /webhook       — AgentPhone call events`);
  // eslint-disable-next-line no-console
  console.log(`  GET   /videos/:file  — rendered mp4s`);
  // eslint-disable-next-line no-console
  console.log(`  GET   /healthz       — liveness`);
  // eslint-disable-next-line no-console
  console.log(`  POST  /test-call     — simulate a webhook (dev only)`);
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  dispatcher: Dispatcher,
): Promise<void> {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";

  if (method === "GET" && url === "/healthz") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === "POST" && (url === "/webhook" || url === "/test-call")) {
    const body = await readJson(req);
    await handleWebhook(body, res, dispatcher);
    return;
  }

  if (method === "GET" && url.startsWith("/videos/")) {
    await serveVideo(url.slice("/videos/".length), res);
    return;
  }

  sendJson(res, 404, { error: "not_found", url });
}

async function handleWebhook(
  body: Record<string, unknown>,
  res: ServerResponse,
  dispatcher: Dispatcher,
): Promise<void> {
  const event = (body["event"] as string) ?? (body["event_type"] as string) ?? "call.transcript";
  const transcript =
    (body["transcript"] as string) ?? (body["text"] as string) ?? "";
  const from = (body["from"] as string) ?? (body["caller_phone"] as string) ?? "";

  // eslint-disable-next-line no-console
  console.log(
    `[server] webhook: event=${event}, from=${from}, transcript="${transcript.slice(0, 80)}"`,
  );

  if (!transcript || !from) {
    sendJson(res, 400, {
      error: "missing_fields",
      need: ["transcript", "from"],
      got: { event, transcript: !!transcript, from: !!from },
    });
    return;
  }

  // We only care about transcript events. Ignore call.started /
  // call.ended for now.
  if (event !== "call.transcript" && event !== "transcript") {
    sendJson(res, 200, { ignored: event });
    return;
  }

  const result = await dispatcher.handleCall(transcript, from);
  sendJson(res, 200, {
    say: result.say,
    end_call: result.endCall,
  });
}

async function serveVideo(filename: string, res: ServerResponse): Promise<void> {
  // Path-traversal guard: filename must not contain path separators
  // after normalization.
  const clean = normalize(filename);
  if (clean.includes("/") || clean.includes("\\") || clean.startsWith("..")) {
    sendJson(res, 400, { error: "bad_filename" });
    return;
  }
  const full = resolvePath(join(PUBLIC_VIDEO_DIR, clean));
  if (!full.startsWith(PUBLIC_VIDEO_DIR)) {
    sendJson(res, 400, { error: "bad_filename" });
    return;
  }
  try {
    const s = await stat(full);
    if (!s.isFile()) throw new Error("not a file");
    res.statusCode = 200;
    res.setHeader(
      "Content-Type",
      extname(full) === ".mp4" ? "video/mp4" : "application/octet-stream",
    );
    res.setHeader("Content-Length", String(s.size));
    // Allow caching — SMS links may be opened multiple times.
    res.setHeader("Cache-Control", "public, max-age=3600");
    createReadStream(full).pipe(res);
  } catch {
    sendJson(res, 404, { error: "video_not_found", filename: clean });
  }
}

// ── HTTP helpers ─────────────────────────────────────────────────────

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

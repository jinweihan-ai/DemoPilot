// ffmpeg post-processing: webm → mp4 + caption burn-in.
//
// Eng review decisions:
//   - Pinned encoding: H.264, 8 Mbps, 30fps, 16:9 default for v1
//   - drawtext for caption burn with `enable='between(t,start,end)'`
//   - spawn() with array args (NEVER shell strings) prevents injection
//
// Pipeline:
//   1. Playwright produces .webm at viewport size, no audio
//   2. ffmpeg input: -i input.webm
//   3. drawtext filter chain — one drawtext per caption, gated by enable= expr
//   4. Output: H.264 mp4, yuv420p (broad compat), pinned bitrate per format

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegStatic from "ffmpeg-static";
import type { ActionTiming } from "demopilot-shared";
import { Errors, DemoPilotError } from "demopilot-shared";

export type OutputFormat = "youtube" | "tiktok";

const FORMAT_BITRATES: Record<OutputFormat, string> = {
  youtube: "8M",
  tiktok: "8M",
};

/**
 * Output canvas per format. Recording is always 1280x720 (so SaaS pages
 * render correctly); the post-process letterboxes/scales into the final
 * canvas. TikTok = 1080x1920 vertical, YouTube = native 1280x720.
 */
const FORMAT_CANVAS: Record<OutputFormat, { w: number; h: number }> = {
  youtube: { w: 1280, h: 720 },
  tiktok: { w: 1080, h: 1920 },
};

export interface EncodeRequest {
  webmPath: string;
  mp4Path: string;
  timeline: ReadonlyArray<ActionTiming>;
  format: OutputFormat;
  /** Override caption font size. Default depends on format. */
  fontSize?: number;
  /**
   * Trim this many milliseconds off the beginning of the recording. Used
   * to cut Chrome-launch + first-navigation dead air at t=0. Caption
   * timings are shifted by the same amount so they stay in sync.
   */
  trimStartMs?: number;
  /**
   * Optional path to a music track (any format ffmpeg accepts: mp3, wav,
   * m4a, etc). Mixed at low volume with auto fade-in/out and looped if
   * shorter than the video. Pass null/undefined for silent output.
   */
  musicPath?: string | null;
  /** Music volume multiplier. Default 0.15 (-16dB). */
  musicVolume?: number;
  /**
   * Generate a TTS voiceover for each caption and mix into the audio
   * track. The voice reads each action's `intent` text at the
   * action's start time.
   */
  voiceover?: boolean;
  /**
   * TTS provider:
   *   "say"    — macOS built-in `say` command. Free, offline,
   *              decent quality. Premium voices like "Ava (Premium)"
   *              are nearly human-quality once downloaded via
   *              System Settings → Accessibility → Spoken Content.
   *   "openai" — OpenAI TTS API. Cross-platform, ~$0.02/demo.
   *              Voices: alloy, echo, fable, onyx, nova, shimmer.
   *              Requires OPENAI_API_KEY env var.
   * Default: "say".
   */
  voiceProvider?: "say" | "openai";
  /**
   * Voice name. For provider=say: e.g. "Allison", "Ava (Premium)".
   * For provider=openai: one of alloy/echo/fable/onyx/nova/shimmer.
   * Default: system default for say, "nova" for openai.
   */
  voice?: string;
  /** Voice volume multiplier. Default 1.0 (relative to music's 0.15). */
  voiceVolume?: number;
  /** Speaking rate in WPM (words per minute). `say` only. Default 175. */
  voiceRate?: number;
  /**
   * Use OpenAI's higher-quality `tts-1-hd` model instead of `tts-1`.
   * Slower (~2× generation time) and ~2× cost ($30 vs $15 per 1M chars).
   * Only relevant when voiceProvider="openai".
   */
  voiceHd?: boolean;
}

export interface EncodeResult {
  mp4Path: string;
  durationSeconds: number;
  fileSize: number;
}

/**
 * Escape a caption string for ffmpeg drawtext. We pass filter args
 * directly to spawn() (no shell), so we only need filter-level escapes
 * — a single `\` before each special char. Doubling produces literal
 * backslashes in the rendered text, or worse, breaks the parser and
 * silently drops everything before the colon (manifests as "Material:
 * Basswood" rendering as just "Basswood").
 *
 * Special chars per ffmpeg drawtext docs:
 *   `\` (escape itself, must be doubled), `:` (option separator),
 *   `'` (string delimiter), `%` (parameter expansion).
 *
 * Control chars (newlines, CR, tabs, NULs) are NOT escapable inside
 * a drawtext expression and have been observed to corrupt ffmpeg's
 * filter-graph parser (manifests as "No such filter: '<duration>'" —
 * the filter parser thinks a downstream `enable='between(t,X,Y)'`
 * value is a separate filter because the chain got broken). Replace
 * them with a single space before doing the escape pass.
 */
export function escapeDrawText(caption: string): string {
  // Strip ASCII control chars (newlines, tabs, CR, NUL, DEL, ...) and
  // collapse whitespace. Control chars corrupt ffmpeg's filter-graph
  // parser. A codepoint loop is used because regex character classes
  // with raw control chars don't survive cleanly through every tool /
  // editor we use.
  let cleaned = "";
  for (let i = 0; i < caption.length; i++) {
    const c = caption.charCodeAt(i);
    cleaned += c < 32 || c === 127 ? " " : caption[i];
  }
  // Replace ASCII apostrophe (U+0027) with the Unicode right-single-
  // quote (U+2019). Reason: ffmpeg's filter parser DOES NOT correctly
  // handle \' inside a text='...' value — it treats the ' as a string
  // terminator regardless of the preceding backslash, then the rest
  // of the caption pollutes the filter chain. This manifests as
  // "No such filter: '<duration>'" because a downstream enable=
  // value gets reparsed as a top-level filter name. Replacing with
  // U+2019 bypasses the escape entirely; it's typographically correct
  // ("don't" → "don’t") and visually indistinguishable in the
  // burned-in caption.
  // Also normalize " (U+0022) to " (U+201D) for consistency, though
  // double-quotes inside '...' are not problematic — just looks nicer.
  return cleaned
    .replace(/\s+/g, " ")
    .trim()
    .replace(/'/g, "’")
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/%/g, "\\%");
}

/**
 * Derive a caption string from an action's intent (what the LLM said it
 * was doing) or a sensible fallback from the action shape.
 */
function captionFor(timing: ActionTiming): string {
  const a = timing.action;
  if (a.intent && a.intent.length > 0) return a.intent;
  switch (a.action) {
    case "click":
      return `Click ${truncate(a.selector, 40)}`;
    case "type":
      return `Type "${truncate(a.value, 30)}"`;
    case "scroll":
      return `Scroll ${a.direction}`;
    case "hover":
      return `Hover ${truncate(a.selector, 40)}`;
    case "navigate":
      return `Open ${a.url}`;
    case "wait":
      return "";
    case "select":
      return `Select ${truncate(a.value, 30)}`;
    case "key":
      return `Press ${a.key}`;
    case "upload": {
      const filename = a.path.split("/").pop() ?? a.path;
      return `Upload ${truncate(filename, 32)}`;
    }
    case "done":
      return "";
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/**
 * Build the ffmpeg drawtext filter chain. One drawtext per caption,
 * each gated by `enable='between(t,start,end)'` so captions only
 * appear during their action's timing window.
 *
 * yFromBottom = pixels from the bottom of the OUTPUT canvas. Caller
 * picks based on format (lower-third for 16:9, "lower-fifth" for 9:16
 * vertical so the caption clears phone-UI-safe area).
 */
function buildDrawtextChain(
  timeline: ReadonlyArray<ActionTiming>,
  fontSize: number,
  yFromBottom: number,
  trimStartMs: number,
): string {
  const filters: string[] = [];
  for (const t of timeline) {
    const caption = captionFor(t);
    if (!caption) continue;

    // Shift timings to account for the trimmed lead-in.
    const startMs = Math.max(0, t.startMs - trimStartMs);
    const endMs = Math.max(0, t.endMs - trimStartMs);
    if (endMs <= 0) continue;

    const startSec = (startMs / 1000).toFixed(3);
    const endSec = (endMs / 1000).toFixed(3);
    const text = escapeDrawText(caption);

    const drawtext = [
      "drawtext=",
      `text='${text}'`,
      `:fontsize=${fontSize}`,
      `:fontcolor=white`,
      `:box=1`,
      `:boxcolor=black@0.65`,
      `:boxborderw=14`,
      `:x=(w-text_w)/2`,
      `:y=h-(text_h+${yFromBottom})`,
      `:enable='between(t,${startSec},${endSec})'`,
    ].join("");
    filters.push(drawtext);
  }
  return filters.join(",");
}

export async function encodeVideo(req: EncodeRequest): Promise<EncodeResult> {
  if (!ffmpegStatic) throw Errors.ffmpegNotFound();

  const canvas = FORMAT_CANVAS[req.format];
  const fontSize =
    req.fontSize ??
    (req.format === "tiktok" ? 52 : 28); // 9:16 viewed on phones — bigger text
  // Caption position from bottom of canvas:
  //   youtube: 56px lower-third inside the 1280×720 video itself.
  //   tiktok:  300px places the caption near the middle of the bottom
  //            letterbox bar when a 1280×720 recording is fit into
  //            1080×1920 (bottom bar spans y≈1264..1920, center ≈1592).
  //            This also clears the bottom ~250px TikTok UI-safe area.
  const yFromBottom = req.format === "tiktok" ? 300 : 56;
  const trimStartMs = Math.max(0, req.trimStartMs ?? 0);

  // Probe webm duration upfront. Used for:
  //   1. Cap output with -t (avoids -shortest+stream_loop hang on infinite music)
  //   2. Schedule a precise audio fade-out 1.5s before the end
  //   3. Final segment boundary when computing voice-stretched timeline
  const webmDuration = await probeDuration(ffmpegStatic, req.webmPath);
  const videoEndOrigMs = Math.max(0, webmDuration * 1000 - trimStartMs);

  // === Voiceover generation (must come BEFORE filter build) ===
  // Voices are generated upfront so we can probe their durations and
  // know where to insert freeze-frame pads. Without voiceover this is
  // a no-op.
  const voiceTracks = req.voiceover
    ? await generateVoiceTracks(req.timeline, trimStartMs, req, ffmpegStatic)
    : [];

  // === Voice-aware stretching ===
  // For each action, decide whether its voice clip overruns the
  // action's natural window and, if so, how much freeze-frame
  // padding to insert. When voiceover is off, segments is empty.
  const stretchedTimeline = req.voiceover
    ? computeStretchedTimeline(req.timeline, voiceTracks, trimStartMs, videoEndOrigMs)
    : { segments: [] as ReadonlyArray<StretchedAction>, totalDurationMs: videoEndOrigMs };
  const needsStretch = anyPaddingNeeded(stretchedTimeline.segments);

  const targetDurationMs = Math.max(500, stretchedTimeline.totalDurationMs);
  const targetDuration = targetDurationMs / 1000;

  // === Video filter chain ===
  // youtube: scale-to-fit inside 1280×720 with letterbox if input AR
  //   differs from 16:9 (handles odd headless viewport sizes).
  // tiktok:  scale-to-fit inside 1080×1920 with black bars centered.
  // `force_original_aspect_ratio=decrease` guarantees the scaled
  // frame never exceeds the canvas in either dimension, so the pad
  // target is always >= scaled input. (ow-iw)/2,(oh-ih)/2 centers it.
  const scalePad = [
    `scale=${canvas.w}:${canvas.h}:force_original_aspect_ratio=decrease:flags=lanczos`,
    `pad=${canvas.w}:${canvas.h}:(ow-iw)/2:(oh-ih)/2:black`,
    `setsar=1`,
  ].join(",");

  // Build drawtext chain. Two paths:
  //   - Stretched: each caption's enable= window uses the NEW (post-
  //     pad) timing so captions stay synced to the visuals after
  //     freeze-frame inserts.
  //   - Normal: original startMs/endMs minus trimStartMs.
  const drawtext = needsStretch
    ? buildStretchedDrawtextChain(
        req.timeline,
        stretchedTimeline.segments,
        fontSize,
        yFromBottom,
      )
    : buildDrawtextChain(req.timeline, fontSize, yFromBottom, trimStartMs);

  // Build the full video filter. Stretched path produces a filter
  // chain that already includes `[v]` as the final label and uses
  // `;` to separate stages, so it's slotted into filter_complex
  // directly. Non-stretched path returns a comma-joined value chain.
  const videoFilterStretched = needsStretch
    ? buildStretchedVideoFilter(stretchedTimeline.segments, scalePad, drawtext)
    : null;
  const videoFilterFlat =
    videoFilterStretched === null
      ? drawtext.length > 0
        ? `${scalePad},${drawtext}`
        : scalePad
      : null;

  // === Build args ===
  const bitrate = FORMAT_BITRATES[req.format];
  const args: string[] = ["-y"];

  // Trim from start (input-side -ss is fast and accurate enough for our
  // multi-second trims; it seeks before decoding).
  if (trimStartMs > 0) {
    args.push("-ss", (trimStartMs / 1000).toFixed(3));
  }
  args.push("-i", req.webmPath);

  // === Audio inputs ===
  // Voice tracks become inputs #1..#N. Music (if any) is input #N+1.
  for (const v of voiceTracks) {
    args.push("-i", v.path);
  }

  // Optional music input. `-stream_loop -1` makes ffmpeg loop the
  // file indefinitely. We rely on the output `-t` flag (below) — NOT
  // `-shortest` — to terminate the mux. `-shortest` is unreliable
  // when one input is an infinite loop and can hang ffmpeg forever.
  const hasMusic = !!req.musicPath;
  const musicInputIndex = 1 + voiceTracks.length;
  if (hasMusic) {
    args.push("-stream_loop", "-1");
    args.push("-i", req.musicPath as string);
  }

  // Voice → segment lookup so we can use the SEQUENTIAL (post-stretch)
  // start time when delaying each voice clip. Without stretching the
  // segments array is empty and we fall back to the voice's original
  // start time.
  const segmentByTimingIdx = new Map<number, StretchedAction>();
  for (const s of stretchedTimeline.segments) {
    if (s.voice) segmentByTimingIdx.set(s.voice.timingIndex, s);
  }

  // === Audio filter graph ===
  const hasAudio = voiceTracks.length > 0 || hasMusic;
  if (hasAudio) {
    const audioChains: string[] = [];
    const mixLabels: string[] = [];

    voiceTracks.forEach((v, i) => {
      const inputIdx = 1 + i;
      const label = `vo${i}`;
      const seg = segmentByTimingIdx.get(v.timingIndex);
      const startMs = seg ? seg.newStartMs : v.origStartMs;
      audioChains.push(
        `[${inputIdx}:a]adelay=${startMs}|${startMs},aformat=channel_layouts=stereo,volume=${(req.voiceVolume ?? 1.0).toFixed(2)}[${label}]`,
      );
      mixLabels.push(label);
    });

    if (hasMusic) {
      const musicVolume = req.musicVolume ?? 0.15;
      const fadeOutDur = 1.5;
      const fadeOutStart = Math.max(0, targetDuration - fadeOutDur).toFixed(3);
      audioChains.push(
        `[${musicInputIndex}:a]volume=${musicVolume},afade=t=in:st=0:d=1.5,afade=t=out:st=${fadeOutStart}:d=${fadeOutDur},aformat=channel_layouts=stereo[music]`,
      );
      mixLabels.push("music");
    }

    const audioFilter =
      mixLabels.length === 1
        ? `${audioChains[0]!.replace(`[${mixLabels[0]}]`, "[a]")}`
        : `${audioChains.join(";")};[${mixLabels.join("][")}]amix=inputs=${mixLabels.length}:duration=longest:normalize=0[a]`;

    // The video filter slot depends on the path:
    //   stretched:    full chain with [v] label; just append ;audio
    //   flat:         needs [0:v]<chain>[v] wrapper
    const videoChain =
      videoFilterStretched !== null
        ? videoFilterStretched
        : `[0:v]${videoFilterFlat}[v]`;
    const filterComplex = `${videoChain};${audioFilter}`;
    args.push("-filter_complex", filterComplex);
    args.push("-map", "[v]", "-map", "[a]");
  } else if (videoFilterStretched !== null) {
    // Stretched video, no audio. filter_complex is needed for the
    // segment+concat machinery; -vf can't do it.
    args.push("-filter_complex", videoFilterStretched);
    args.push("-map", "[v]");
    args.push("-an");
  } else {
    args.push("-vf", videoFilterFlat as string);
    args.push("-an");
  }

  // Hard duration cap. Required when music is `-stream_loop -1` so the
  // mux actually terminates, AND when voice stretching extends the
  // total duration past the source video's natural length.
  args.push("-t", targetDuration.toFixed(3));

  // Encoder
  args.push(
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-b:v", bitrate,
    "-maxrate", bitrate,
    "-bufsize", "16M",
    "-pix_fmt", "yuv420p",
    "-r", "30",
    "-movflags", "+faststart",
  );
  if (hasAudio) {
    args.push("-c:a", "aac", "-b:a", "128k");
  }
  args.push(req.mp4Path);

  try {
    await runFfmpeg(ffmpegStatic, args);
  } finally {
    // Best-effort cleanup of voiceover tempfiles.
    for (const v of voiceTracks) {
      await rm(v.path, { force: true }).catch(() => {});
    }
  }

  const fileStat = await stat(req.mp4Path);
  const duration = await probeDuration(ffmpegStatic, req.mp4Path);

  return {
    mp4Path: req.mp4Path,
    durationSeconds: duration,
    fileSize: fileStat.size,
  };
}

function runFfmpeg(bin: string, args: ReadonlyArray<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => {
      void dumpFfmpegArgs(args, err.message).then(() => {
        reject(
          new DemoPilotError({
            code: "FFMPEG_FAILED",
            userMessage:
              "Failed to run ffmpeg. Args dumped to ~/.demopilot/last-ffmpeg-args.txt for inspection.",
            retryHint: "manual",
            context: { stderr: err.message },
            cause: err,
          }),
        );
      });
    });
    proc.on("close", (exitCode) => {
      if (exitCode === 0) {
        resolve();
      } else {
        // Dump the full filter chain so the user (and the next debug
        // session) can see exactly what ffmpeg choked on. The error's
        // stderr only shows the parser's complaint; the args show the
        // input that triggered it.
        void dumpFfmpegArgs(args, stderr).then(() => {
          reject(Errors.ffmpegFailed(stderr));
        });
      }
    });
  });
}

/**
 * On ffmpeg failure, write the full args list (one per line) plus the
 * captured stderr to ~/.demopilot/last-ffmpeg-args.txt. The filter
 * graph for a 60s video with 20+ captions can be 10KB+ — too long for
 * the error context, but invaluable for diagnosing parser failures
 * like "No such filter: '<duration>'" where the chain got broken at
 * a specific point.
 */
async function dumpFfmpegArgs(
  args: ReadonlyArray<string>,
  stderrText: string,
): Promise<void> {
  try {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = join(homedir(), ".demopilot");
    await mkdir(dir, { recursive: true });
    const out =
      "# ffmpeg failed. Args (one per line, then stderr below):\n\n" +
      args.map((a, i) => `[${i}] ${a}`).join("\n") +
      "\n\n# === stderr ===\n\n" +
      stderrText;
    await writeFile(join(dir, "last-ffmpeg-args.txt"), out, "utf8");
  } catch {
    // best-effort
  }
}

/** A generated voiceover clip + the time it should start (post-trim). */
interface VoiceTrack {
  path: string;
  /** Original action start in post-trim ms (before any stretching). */
  origStartMs: number;
  /** Action this voice corresponds to — needed to map back when stretching. */
  timingIndex: number;
  /** Filled in after probing. ms. */
  durationMs?: number;
}

/**
 * Generate one TTS voiceover clip per non-empty caption via macOS
 * `say`. Each clip is an AIFF file under tmpdir(); cleanup happens in
 * encodeVideo's finally block.
 *
 * Voice and rate come from the caller (via EncodeRequest). Captions
 * with empty intent are skipped — those are typically `wait` and
 * `done` actions that don't need narration.
 *
 * On non-macOS platforms `say` doesn't exist; we surface a clear
 * error rather than silently producing a video without voiceover.
 */
async function generateVoiceTracks(
  timeline: ReadonlyArray<ActionTiming>,
  trimStartMs: number,
  req: EncodeRequest,
  ffmpegBin: string,
): Promise<VoiceTrack[]> {
  const provider = req.voiceProvider ?? "say";
  // Pre-flight: openai requires an API key. Fail fast with a clear
  // message rather than crashing on the first per-caption fetch.
  if (provider === "openai" && !process.env["OPENAI_API_KEY"]) {
    throw new DemoPilotError({
      code: "FFMPEG_FAILED",
      userMessage:
        "OPENAI_API_KEY is not set. Either export it or use --voice-provider say.",
      retryHint: "manual",
    });
  }
  const fileExt = provider === "openai" ? "mp3" : "aiff";

  const tracks: VoiceTrack[] = [];
  for (let i = 0; i < timeline.length; i++) {
    const t = timeline[i]!;
    const text = captionFor(t);
    if (!text) continue;
    const startMs = Math.max(0, t.startMs - trimStartMs);
    const path = join(
      tmpdir(),
      `demopilot-voice-${randomBytes(6).toString("hex")}.${fileExt}`,
    );
    try {
      if (provider === "openai") {
        await runOpenAITTS(text, path, validateOpenAIVoice(req.voice), !!req.voiceHd);
      } else {
        await runSay(text, path, req.voice, req.voiceRate);
      }
    } catch (err) {
      // Cleanup any tracks already generated, then bail.
      for (const v of tracks) await rm(v.path, { force: true }).catch(() => {});
      throw new DemoPilotError({
        code: "FFMPEG_FAILED",
        userMessage:
          provider === "openai"
            ? `OpenAI TTS failed: ${(err as Error).message}`
            : "Voiceover generation failed. macOS `say` command is required " +
              "for --voice-provider say. Try --voice-provider openai (cross-platform) " +
              "or omit the flag.",
        retryHint: "manual",
        context: { failedText: text, provider },
        cause: err instanceof Error ? err : undefined,
      });
    }
    // Probe duration so the stretch logic can plan freeze-frame inserts.
    const durationMs = await probeMediaDurationMs(ffmpegBin, path);
    tracks.push({ path, origStartMs: startMs, timingIndex: i, durationMs });
  }
  return tracks;
}

/** Probe a media file's duration in milliseconds. Returns 0 on failure. */
function probeMediaDurationMs(bin: string, path: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(bin, ["-i", path, "-hide_banner"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    proc.on("error", () => resolve(0));
    proc.on("close", () => {
      const m = stderr.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
      if (!m) return resolve(0);
      const h = Number(m[1]);
      const min = Number(m[2]);
      const s = Number(m[3]);
      resolve((h * 3600 + min * 60 + s) * 1000);
    });
  });
}

/**
 * Per-action info after voice-aware stretching. The video gets
 * extended (freeze-frame padding inserted between actions) so each
 * voice clip has room to finish before the next action's voice
 * starts.
 */
interface StretchedAction {
  /** ORIGINAL post-trim segment in the source video. */
  origStartMs: number;
  /** Original segment end (= next action's start, or video end for last). */
  origEndMs: number;
  /** Extra freeze-frame padding to add at the END of this segment. */
  padAfterMs: number;
  /** Voice for this action, if any. Already mapped 1:1 with action index. */
  voice?: VoiceTrack;
  /** START of this action in the OUTPUT (stretched) timeline. ms. */
  newStartMs: number;
  /** END of this action in the output timeline. ms. */
  newEndMs: number;
}

const VOICE_TAIL_GAP_MS = 150;

/**
 * Walk the timeline and decide where to insert freeze-frame pads so
 * each voice clip plays in full before the next action's voice. The
 * "natural" duration of action i is `action[i+1].startMs -
 * action[i].startMs` (or video end for the last). If voice[i]
 * exceeds that, we insert padding equal to the overrun + a small
 * tail gap.
 *
 * Returns segments aligned to action[i].startMs boundaries, plus the
 * total output duration in ms.
 */
function computeStretchedTimeline(
  timeline: ReadonlyArray<ActionTiming>,
  voices: VoiceTrack[],
  trimStartMs: number,
  videoEndOrigMs: number,
): { segments: StretchedAction[]; totalDurationMs: number } {
  const voiceByIdx = new Map<number, VoiceTrack>();
  for (const v of voices) voiceByIdx.set(v.timingIndex, v);

  const segments: StretchedAction[] = [];
  let cumShiftMs = 0;
  for (let i = 0; i < timeline.length; i++) {
    const t = timeline[i]!;
    const next = timeline[i + 1];
    const origStartMs = Math.max(0, t.startMs - trimStartMs);
    const origEndMs = next
      ? Math.max(origStartMs, next.startMs - trimStartMs)
      : videoEndOrigMs;
    const naturalDurMs = origEndMs - origStartMs;
    const v = voiceByIdx.get(i);
    const voiceDurMs = v?.durationMs ?? 0;
    const requiredDurMs =
      voiceDurMs > 0 ? Math.max(naturalDurMs, voiceDurMs + VOICE_TAIL_GAP_MS) : naturalDurMs;
    const padAfterMs = requiredDurMs - naturalDurMs;

    segments.push({
      origStartMs,
      origEndMs,
      padAfterMs,
      ...(v && { voice: v }),
      newStartMs: origStartMs + cumShiftMs,
      newEndMs: origStartMs + cumShiftMs + requiredDurMs,
    });
    cumShiftMs += padAfterMs;
  }
  return { segments, totalDurationMs: videoEndOrigMs + cumShiftMs };
}

/** True if any segment requires freeze-frame padding (voice overrun). */
function anyPaddingNeeded(segments: ReadonlyArray<StretchedAction>): boolean {
  return segments.some((s) => s.padAfterMs > 1); // 1ms tolerance
}

/**
 * Like buildDrawtextChain but uses each segment's NEW (post-stretch)
 * start and end so captions stay in sync with the visuals after
 * freeze-frame inserts.
 */
function buildStretchedDrawtextChain(
  timeline: ReadonlyArray<ActionTiming>,
  segments: ReadonlyArray<StretchedAction>,
  fontSize: number,
  yFromBottom: number,
): string {
  const filters: string[] = [];
  for (let i = 0; i < timeline.length; i++) {
    const t = timeline[i]!;
    const seg = segments[i];
    if (!seg) continue;
    const caption = captionFor(t);
    if (!caption) continue;
    if (seg.newEndMs <= 0) continue;

    const startSec = (seg.newStartMs / 1000).toFixed(3);
    const endSec = (seg.newEndMs / 1000).toFixed(3);
    const text = escapeDrawText(caption);

    const drawtext = [
      "drawtext=",
      `text='${text}'`,
      `:fontsize=${fontSize}`,
      `:fontcolor=white`,
      `:box=1`,
      `:boxcolor=black@0.65`,
      `:boxborderw=14`,
      `:x=(w-text_w)/2`,
      `:y=h-(text_h+${yFromBottom})`,
      `:enable='between(t,${startSec},${endSec})'`,
    ].join("");
    filters.push(drawtext);
  }
  return filters.join(",");
}

/**
 * Build the video filter chain when voice-aware stretching is needed.
 * Splits the source into N segments at action boundaries, applies
 * freeze-frame padding to each via tpad, concats them, then runs the
 * normal scale/pad/drawtext pass.
 *
 * Caller passes already-stretched drawtext (with newStart/newEnd
 * timings).
 */
function buildStretchedVideoFilter(
  segments: ReadonlyArray<StretchedAction>,
  scalePad: string,
  drawtext: string,
): string {
  const N = segments.length;
  const chains: string[] = [];
  // Split into N references.
  const splitOuts = segments.map((_, i) => `[s${i}_in]`).join("");
  chains.push(`[0:v]split=${N}${splitOuts}`);
  const concatIns: string[] = [];
  segments.forEach((s, i) => {
    const startSec = (s.origStartMs / 1000).toFixed(3);
    const endSec = (s.origEndMs / 1000).toFixed(3);
    const padSec = (s.padAfterMs / 1000).toFixed(3);
    const tpad =
      s.padAfterMs > 1 ? `,tpad=stop_mode=clone:stop_duration=${padSec}` : "";
    chains.push(
      `[s${i}_in]trim=start=${startSec}:end=${endSec},setpts=PTS-STARTPTS${tpad}[s${i}]`,
    );
    concatIns.push(`[s${i}]`);
  });
  // Concat all segments back into one continuous stream.
  chains.push(`${concatIns.join("")}concat=n=${N}:v=1:a=0[vstretched]`);
  // Apply normal scale/pad + drawtext on the stretched stream.
  const tail = drawtext.length > 0 ? `,${drawtext}` : "";
  chains.push(`[vstretched]${scalePad}${tail}[v]`);
  return chains.join(";");
}

/** Run `say` to generate one AIFF for one caption. */
function runSay(
  text: string,
  outPath: string,
  voice: string | undefined,
  rate: number | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ["-o", outPath];
    if (voice) args.push("-v", voice);
    if (rate) args.push("-r", String(rate));
    args.push(text);
    const proc = spawn("say", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`say exited ${code}: ${stderr.trim()}`));
    });
  });
}

/** OpenAI TTS valid voice names. Other inputs are rejected upfront. */
const OPENAI_VOICES = [
  "alloy",
  "echo",
  "fable",
  "onyx",
  "nova",
  "shimmer",
] as const;

function validateOpenAIVoice(v: string | undefined): string {
  if (!v) return "nova"; // good default for narration
  if ((OPENAI_VOICES as readonly string[]).includes(v)) return v;
  throw new Error(
    `Invalid OpenAI voice "${v}". Must be one of: ${OPENAI_VOICES.join(", ")}.`,
  );
}

/**
 * Generate one MP3 from OpenAI's text-to-speech endpoint. Uses the
 * fetch global (Node 18+). The MP3 file is written directly to
 * outPath; ffmpeg can ingest it like any other audio input.
 */
async function runOpenAITTS(
  text: string,
  outPath: string,
  voice: string,
  hd: boolean,
): Promise<void> {
  const apiKey = process.env["OPENAI_API_KEY"];
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set in the environment.");
  }
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: hd ? "tts-1-hd" : "tts-1",
      voice,
      input: text,
      response_format: "mp3",
    }),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => "(no body)");
    throw new Error(
      `OpenAI TTS API ${response.status}: ${errText.slice(0, 300)}`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  await writeFile(outPath, buffer);
}

/** Get duration of a media file via ffmpeg stderr parsing. */
function probeDuration(bin: string, path: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(bin, ["-i", path, "-hide_banner"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    proc.on("close", () => {
      const m = stderr.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
      if (!m) return resolve(0);
      const h = Number(m[1]);
      const min = Number(m[2]);
      const s = Number(m[3]);
      resolve(h * 3600 + min * 60 + s);
    });
  });
}

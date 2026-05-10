// Answer cache for the AgentPhone dispatcher.
//
// Stage moment: when the same walkthrough question is asked twice,
// the second call texts the video URL in ~1 second (cache hit) instead
// of waiting ~30-90 seconds for a fresh render. The pitch beat is:
//
//   "Now ask the same question again."
//   📞 *redial*  →  3 seconds later, SMS arrives.
//   "That's Supermemory — cache hit on the second ask."
//
// Implementation: per-store key/value store with disk persistence.
// Phase 1 (this file): deterministic key match on (storeDomain,
// recipeKey). Phase 2 (separate module): Supermemory API around the
// same interface for semantic match on different phrasings.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface CachedAnswer {
  /** Either the URL of a pre-rendered video (walkthrough) or the
   *  literal SMS body to send. For Phase 1 we mostly cache videoUrl;
   *  Phase 2 may also cache the resolved SMS body for inventory /
   *  order_status responses. */
  videoUrl?: string;
  smsBody: string;
  generatedAtMs: number;
  hitCount: number;
}

interface CacheFile {
  $schema: "demopilot-answer-cache-v1";
  entries: Array<[string, CachedAnswer]>;
}

export class AnswerCache {
  private mem = new Map<string, CachedAnswer>();
  private writeQueued = false;
  private writePromise: Promise<void> = Promise.resolve();

  /** @param filePath JSON file backing the cache. Loaded at start,
   *  rewritten async on each mutation. Pass a path inside the
   *  DemoPilot profile dir for per-machine persistence, or a project-
   *  local path for per-repo testing. */
  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CacheFile>;
      if (Array.isArray(parsed.entries)) {
        for (const [k, v] of parsed.entries) {
          if (typeof k === "string" && v && typeof v === "object") {
            this.mem.set(k, v as CachedAnswer);
          }
        }
        // eslint-disable-next-line no-console
        console.log(
          `[cache] loaded ${this.mem.size} entries from ${this.filePath}`,
        );
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // eslint-disable-next-line no-console
        console.warn(
          `[cache] couldn't load ${this.filePath}: ${(err as Error).message}. Starting fresh.`,
        );
      }
    }
  }

  /** Look up a cached answer by deterministic key. Increments hitCount
   *  on the in-memory entry; persists asynchronously. */
  hit(key: string): CachedAnswer | undefined {
    const entry = this.mem.get(key);
    if (!entry) return undefined;
    entry.hitCount += 1;
    this.scheduleWrite();
    return entry;
  }

  /** Insert or replace an answer under a key. */
  put(key: string, answer: Omit<CachedAnswer, "hitCount">): void {
    const existing = this.mem.get(key);
    this.mem.set(key, {
      ...answer,
      hitCount: existing?.hitCount ?? 0,
    });
    this.scheduleWrite();
  }

  /** Count of entries (for log lines). */
  size(): number {
    return this.mem.size;
  }

  /** Compose the canonical key for a walkthrough recipe. Per-store +
   *  per-recipe so different merchants don't collide and re-renders
   *  for different recipes don't overwrite each other. */
  static walkthroughKey(storeDomain: string, recipeKey: string): string {
    return `${storeDomain}::walkthrough::${recipeKey}`;
  }

  /** Wait until any pending disk-write completes. Useful in tests +
   *  graceful shutdown. */
  async flush(): Promise<void> {
    await this.writePromise;
  }

  // ── private ────────────────────────────────────────────────────

  private scheduleWrite(): void {
    if (this.writeQueued) return;
    this.writeQueued = true;
    // Coalesce rapid mutations into a single write. queueMicrotask
    // would defer until the current task completes; setImmediate
    // is one tick later, batching multiple sync put() calls into one
    // write.
    setImmediate(() => {
      this.writeQueued = false;
      this.writePromise = this.persist();
    });
  }

  private async persist(): Promise<void> {
    const data: CacheFile = {
      $schema: "demopilot-answer-cache-v1",
      entries: [...this.mem.entries()],
    };
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      // Write to a tmpfile + rename so a crash mid-write doesn't
      // corrupt the cache.
      const tmp = this.filePath + ".tmp";
      await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
      const { rename } = await import("node:fs/promises");
      await rename(tmp, this.filePath);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[cache] persist failed: ${(err as Error).message}. In-memory cache still active.`,
      );
    }
  }
}

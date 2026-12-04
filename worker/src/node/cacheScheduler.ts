import type { Platform } from "../cache/map";

const PLATFORMS: Platform[] = ["kleinanzeigen", "wggesucht", "immoscout"];

export interface SchedulerDatabase {
  prepare(sql: string): any;
}

export interface CacheSchedulerOptions {
  enabled?: boolean;
  now?: () => number;
  random?: () => number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  onError?: (error: unknown) => void;
}

export function startCacheSyncScheduler(
  db: SchedulerDatabase,
  run: (platform: Platform) => Promise<unknown>,
  options: CacheSchedulerOptions = {},
): { stop(): void } {
  if (options.enabled === false) return { stop() {} };

  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const schedule = options.setInterval ?? setInterval;
  const clear = options.clearInterval ?? clearInterval;
  const onError = options.onError ?? ((error: unknown) => {
    console.error("cache sync scheduler failed:", error instanceof Error ? error.message : "unknown error");
  });
  let running = false;

  for (const platform of PLATFORMS) {
    db.prepare("INSERT OR IGNORE INTO sync_state(platform,next_run_at) VALUES(?,?)")
      .run(platform, now() + (1 + Math.floor(random() * 5)) * 60_000);
  }

  const timer = schedule(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        const due = db.prepare("SELECT platform FROM sync_state WHERE next_run_at IS NOT NULL AND next_run_at <= ?")
          .all(now()) as { platform: Platform }[];
        for (const { platform } of due) {
          await run(platform);
        }
      } catch (error) {
        onError(error);
      } finally {
        running = false;
      }
    })();
  }, 60_000);
  timer.unref?.();

  return { stop: () => clear(timer) };
}

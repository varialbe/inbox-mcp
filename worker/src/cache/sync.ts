import type { AccountService } from "../accounts";
import type { SiteName } from "../sites";
import type { Platform } from "./map";
import { CacheStore, type CacheDatabase } from "./store";
import { ProspectStore } from "../prospects";

const PLATFORMS: Platform[] = ["kleinanzeigen", "wggesucht", "immoscout"];
const minute = 60_000;

export const SYNC_BACKOFF_MIN_MS = 15 * minute;
export const SYNC_BACKOFF_MAX_MS = 6 * 60 * minute;
export const SESSION_INVALID_RETRY_MS = 30 * minute;

export type ThreadMode = "read_only" | "all" | "none";

export interface SyncOptions {
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  threadMode?: ThreadMode;
}

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function quietHours(now = Date.now()): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  return hour >= 1 && hour < 7;
}

function quietHoursEnd(now: number): number {
  const dateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = Number(dateParts.find((part) => part.type === "year")?.value);
  const month = Number(dateParts.find((part) => part.type === "month")?.value);
  const day = Number(dateParts.find((part) => part.type === "day")?.value);
  const hour = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "2-digit",
    hourCycle: "h23",
  }).format(now));
  const target = hour < 7
    ? new Date(Date.UTC(year, month - 1, day, 7))
    : new Date(Date.UTC(year, month - 1, day + 1, 7));

  // Berlin is UTC+1 or UTC+2; determine the offset for the target local date.
  const shown = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(target);
  const localHour = Number(shown.find((part) => part.type === "hour")?.value);
  const localDay = Number(shown.find((part) => part.type === "day")?.value);
  const localAsUtc = Date.UTC(
    Number(shown.find((part) => part.type === "year")?.value),
    Number(shown.find((part) => part.type === "month")?.value) - 1,
    localDay,
    localHour,
  );
  return target.getTime() + (target.getTime() - localAsUtc);
}

export function nextSyncDelay(random = Math.random): number {
  return 20 * minute + Math.floor(random() * 20 * minute);
}

export function backoffDelay(previousMs: number | null): number {
  return Math.min(
    SYNC_BACKOFF_MAX_MS,
    Math.max(SYNC_BACKOFF_MIN_MS, (previousMs ?? SYNC_BACKOFF_MIN_MS / 2) * 2),
  );
}

function mode(value: string | undefined): ThreadMode {
  return value === "all" || value === "none" ? value : "read_only";
}

function blockedError(error: unknown): boolean {
  return /403|429|captcha|block|transportfailure|network failure|rate limit/i.test(
    error instanceof Error ? `${error.name} ${error.message}` : String(error),
  );
}

export class CacheSync {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly threadMode: ThreadMode;
  private running = new Set<Platform>();

  constructor(
    private readonly db: CacheDatabase,
    private readonly accounts: AccountService,
    options: SyncOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? sleepDefault;
    this.threadMode = options.threadMode ?? mode(process.env.SYNC_THREADS);
  }

  async run(platform?: Platform, manual = false): Promise<Record<string, unknown>> {
    const targets = platform ? [platform] : PLATFORMS;
    const results: Record<string, unknown> = {};
    for (const site of targets) {
      results[site] = await this.runOne(site, manual);
    }
    return results;
  }

  private async runOne(site: Platform, manual: boolean): Promise<Record<string, unknown>> {
    if (this.running.has(site)) return { skipped: true, reason: "already_running" };
    this.running.add(site);
    const now = this.now();
    let previousBackoff: number | null = null;

    try {
      const state = await this.db.prepare("SELECT * FROM sync_state WHERE platform=?")
        .bind(site)
        .first() as any;
      previousBackoff = typeof state?.backoff_ms === "number" ? state.backoff_ms : null;

      if (!manual && quietHours(now)) {
        const next = quietHoursEnd(now);
        await this.db.prepare("INSERT INTO sync_state(platform,next_run_at) VALUES(?,?) ON CONFLICT(platform) DO UPDATE SET next_run_at=excluded.next_run_at")
          .bind(site, next)
          .run();
        return { skipped: true, reason: "quiet_hours", next_run_at: next };
      }
      if (state?.backoff_until > now) {
        return { skipped: true, reason: "backoff", wait_seconds: Math.ceil((state.backoff_until - now) / 1000) };
      }
      if (manual && state?.last_manual_at && now - state.last_manual_at < 5 * minute) {
        return {
          skipped: true,
          reason: "rate_limited",
          wait_seconds: Math.ceil((5 * minute - (now - state.last_manual_at)) / 1000),
        };
      }

      const status = await this.accounts.sessionStatus() as any;
      if (!status?.sites?.[site]?.valid) {
        // Push the next run forward, otherwise MIN(next_run_at) stays in the past and the
        // keepalive alarm re-fires immediately in a tight loop against every platform.
        const next = now + SESSION_INVALID_RETRY_MS;
        await this.db.prepare("INSERT INTO sync_state(platform,next_run_at) VALUES(?,?) ON CONFLICT(platform) DO UPDATE SET next_run_at=excluded.next_run_at")
          .bind(site, next)
          .run();
        return { skipped: true, reason: "session_invalid", next_run_at: next };
      }

      await this.db.prepare("INSERT INTO sync_state(platform,last_manual_at) VALUES(?,?) ON CONFLICT(platform) DO UPDATE SET last_manual_at=excluded.last_manual_at")
        .bind(site, manual ? now : (state?.last_manual_at ?? null))
        .run();

      const cache = new CacheStore(this.db, this.now);
      const list = await this.accounts.listConversations(site as SiteName, 1, 50);
      await cache.upsertList(site, list.conversations);
      await this.db.prepare("INSERT INTO sync_state(platform,last_list_check_at) VALUES(?,?) ON CONFLICT(platform) DO UPDATE SET last_list_check_at=excluded.last_list_check_at")
        .bind(site, this.now())
        .run();

      let fetched = 0;
      const modeNow = this.threadMode;
      if (modeNow !== "none") {
        const cached = await cache.list({ platform: site, limit: 50 });
        const candidateRows = await this.db.prepare("SELECT remote_id,last_message_at,thread_last_message_at,unread FROM conversations WHERE platform=? AND (thread_fetched_at IS NULL OR COALESCE(last_message_at,'')<>COALESCE(thread_last_message_at,'')) ORDER BY COALESCE(last_message_at,'') DESC LIMIT 50")
          .bind(site)
          .all();
        const candidates = (candidateRows.results ?? [])
          .filter((conversation: any) => modeNow === "all" || !conversation.unread)
          .map((conversation: any) => cached.conversations.find((item) => item.id === conversation.remote_id))
          .filter(Boolean) as typeof cached.conversations;

        for (const candidate of candidates.slice(0, 10)) {
          if (fetched > 0) await this.sleep(3_000 + Math.floor(this.random() * 5_001));
          if (modeNow === "read_only" && candidate.unread) continue;
          const detail = await this.accounts.getConversation(site as SiteName, candidate.id);
          await cache.upsertDetail(detail);
          fetched++;
        }
      }

      await this.db.prepare("INSERT INTO sync_state(platform,next_run_at,backoff_until,last_error,last_ok_at,backoff_ms) VALUES(?,?,?,?,?,NULL) ON CONFLICT(platform) DO UPDATE SET next_run_at=excluded.next_run_at,backoff_until=NULL,last_error=NULL,last_ok_at=excluded.last_ok_at,backoff_ms=NULL")
        .bind(site, this.now() + nextSyncDelay(this.random), null, null, this.now())
        .run();
      await new ProspectStore(this.db, this.now).refreshFromConversations().catch(() => undefined);
      return { synced: true, conversations: list.conversations.length, threads: fetched };
    } catch (error) {
      const delay = backoffDelay(previousBackoff);
      const shouldBackoff = blockedError(error);
      await this.db.prepare("INSERT INTO sync_state(platform,next_run_at,backoff_until,last_error,backoff_ms) VALUES(?,?,?,?,?) ON CONFLICT(platform) DO UPDATE SET next_run_at=excluded.next_run_at,backoff_until=excluded.backoff_until,last_error=excluded.last_error,backoff_ms=excluded.backoff_ms")
        .bind(
          site,
          now + delay,
          shouldBackoff ? now + delay : null,
          error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "sync failed",
          shouldBackoff ? delay : null,
        )
        .run();
      return {
        synced: false,
        error: error instanceof Error ? error.message : "sync failed",
        retry_in_seconds: Math.ceil(delay / 1000),
      };
    } finally {
      this.running.delete(site);
    }
  }
}

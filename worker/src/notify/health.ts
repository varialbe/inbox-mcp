import type { Fetcher } from "../accountSites";
import type { KeepAliveResult } from "../accounts";
import type { DurableStore } from "../setup";
import type { SiteName } from "../sites";
import { sendTelegramMessage, TELEGRAM_COOLDOWN_MS, type TelegramEnv } from "./telegram";

export const HEALTH_ALERT_AFTER_MS = 2 * 60 * 60 * 1000;
const FAILED_SINCE = "health:keepalive-failed-since:";
const ALERTED = "health:alerted:";
const SITES = ["kleinanzeigen", "wggesucht", "immoscout"] as const;

const LABELS: Record<SiteName, string> = {
  kleinanzeigen: "Kleinanzeigen",
  wggesucht: "WG-Gesucht",
  immoscout: "ImmoScout24",
};

export interface SyncHealthRow {
  platform: string;
  last_ok_at: number | null;
  last_error: string | null;
  backoff_until: number | null;
}

export interface WatchHealthOptions {
  results: Partial<Record<SiteName, KeepAliveResult>>;
  syncRows: SyncHealthRow[];
  storage: DurableStore;
  resetSync: (site: SiteName) => Promise<void>;
  env?: TelegramEnv;
  now?: () => number;
  fetcher?: Fetcher;
}

export interface HealthOutcome {
  alerted: SiteName[];
  recovered: SiteName[];
  syncReset: SiteName[];
}

const hours = (ms: number): string => `${Math.max(2, Math.round(ms / 3_600_000))} Std.`;

export async function watchHealth(options: WatchHealthOptions): Promise<HealthOutcome> {
  const now = (options.now ?? Date.now)();
  const outcome: HealthOutcome = { alerted: [], recovered: [], syncReset: [] };
  const canSend = Boolean(options.env?.TELEGRAM_BOT_TOKEN?.trim() && options.env?.TELEGRAM_CHAT_ID?.trim());

  for (const site of SITES) {
    const result = options.results[site];
    const row = options.syncRows.find((item) => item.platform === site);
    const failedSince = await options.storage.get<number>(`${FAILED_SINCE}${site}`);

    let keepaliveSince: number | null = null;
    if (result === "failed") {
      keepaliveSince = failedSince ?? now;
      if (failedSince === undefined) await options.storage.put(`${FAILED_SINCE}${site}`, now);
    } else if (failedSince !== undefined) {
      await options.storage.delete(`${FAILED_SINCE}${site}`);
      if (result === "alive" && row?.backoff_until && row.backoff_until > now) {
        await options.resetSync(site);
        outcome.syncReset.push(site);
        continue;
      }
    }

    const syncSince = row?.last_error && row.last_ok_at ? row.last_ok_at : null;
    const reasons: string[] = [];
    let since = now;
    if (keepaliveSince !== null && now - keepaliveSince >= HEALTH_ALERT_AFTER_MS) {
      reasons.push("Keepalive schlägt fehl");
      since = Math.min(since, keepaliveSince);
    }
    if (syncSince !== null && now - syncSince >= HEALTH_ALERT_AFTER_MS) {
      reasons.push(`Postfach-Sync hängt (${String(row?.last_error).slice(0, 120)})`);
      since = Math.min(since, syncSince);
    }

    const alertedAt = await options.storage.get<number>(`${ALERTED}${site}`);
    if (reasons.length) {
      if (!canSend || (alertedAt !== undefined && now - alertedAt < TELEGRAM_COOLDOWN_MS)) continue;
      const text = `inbox-mcp: ${LABELS[site]} gestört seit ca. ${hours(now - since)}: ${reasons.join("; ")}. `
        + "Login im Browser ist evtl. noch gültig – Server prüfen (docker logs inbox-mcp).";
      if (await sendTelegramMessage(options.env ?? {}, text, options.fetcher)) {
        await options.storage.put(`${ALERTED}${site}`, now);
        outcome.alerted.push(site);
      }
    } else if (alertedAt !== undefined && result !== "failed" && keepaliveSince === null) {
      await options.storage.delete(`${ALERTED}${site}`);
      outcome.recovered.push(site);
      if (canSend) await sendTelegramMessage(options.env ?? {}, `inbox-mcp: ${LABELS[site]} läuft wieder.`, options.fetcher);
    }
  }
  return outcome;
}

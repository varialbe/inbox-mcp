import type { Fetcher } from "../accountSites";
import type { KeepAliveResult } from "../accounts";
import type { DurableStore } from "../setup";
import type { SiteName } from "../sites";

export const TELEGRAM_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const NOTIFY_PREFIX = "telegram-notified:";

const SITE_LABELS: Record<SiteName, string> = {
  kleinanzeigen: "Kleinanzeigen",
  wggesucht: "WG-Gesucht",
  immoscout: "ImmoScout24",
};

export interface TelegramEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}

export interface NotifyEndedOptions {
  results: Partial<Record<SiteName, KeepAliveResult>>;
  storage: DurableStore;
  mintLoginLink: () => Promise<{ url: string }>;
  env: TelegramEnv;
  now?: () => number;
  fetcher?: Fetcher;
}

export async function sendTelegramMessage(
  env: TelegramEnv,
  text: string,
  fetcher: Fetcher = (input, init) => fetch(input, init),
): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return false;

  try {
    const response = await fetcher(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.warn(`telegram notification failed status=${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.warn(`telegram notification error=${error instanceof Error ? error.name : "unknown"}`);
    return false;
  }
}

export async function notifyEndedSessions(options: NotifyEndedOptions): Promise<SiteName[]> {
  const token = options.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = options.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return [];

  const now = (options.now ?? Date.now)();
  const ended = (["kleinanzeigen", "wggesucht", "immoscout"] as const).filter(
    (site) => options.results[site] === "ended",
  );
  if (!ended.length) return [];

  const due: SiteName[] = [];
  for (const site of ended) {
    const last = await options.storage.get<number>(`${NOTIFY_PREFIX}${site}`);
    if (last === undefined || now - last >= TELEGRAM_COOLDOWN_MS) {
      due.push(site);
    }
  }
  if (!due.length) return [];

  const { url } = await options.mintLoginLink();
  const names = due.map((site) => SITE_LABELS[site]).join(", ");
  const text = `inbox-mcp: Sitzung abgelaufen (${names}). Bitte neu einloggen (15 Min. gültig): ${url}`;
  const sent = await sendTelegramMessage(options.env, text, options.fetcher);
  if (!sent) return [];

  for (const site of due) {
    await options.storage.put(`${NOTIFY_PREFIX}${site}`, now);
  }
  return due;
}

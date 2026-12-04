import { isPlatformUrl } from "./contract";

const lastNavigation = new Map<string, number>();
const queues = new Map<string, Promise<void>>();
const DOMAIN_GAP_MS = 3000;

function domainOf(raw: string): string {
  const host = new URL(raw).hostname.toLowerCase();
  return host.endsWith(".kleinanzeigen.de") || host === "kleinanzeigen.de" ? "kleinanzeigen.de"
    : host.endsWith(".wg-gesucht.de") || host === "wg-gesucht.de" ? "wg-gesucht.de" : "immobilienscout24.de";
}

/** Shared process-wide pacing for browse and browser-fetch navigation. */
export async function pacePlatformNavigation(raw: string, now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<void> {
  if (!isPlatformUrl(raw)) throw new Error("Refused non-platform URL");
  const domain = domainOf(raw);
  const previous = queues.get(domain) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  queues.set(domain, previous.then(() => current));
  await previous;
  try {
    const wait = DOMAIN_GAP_MS - (now() - (lastNavigation.get(domain) ?? 0));
    if (lastNavigation.has(domain) && wait > 0) await sleep(wait);
    lastNavigation.set(domain, now());
  } finally {
    release();
  }
}

export function resetNavigationLimiterForTests(): void {
  lastNavigation.clear();
  queues.clear();
}

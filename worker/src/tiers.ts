import type { Fetcher } from "./accountSites";
import { isPlatformUrl } from "./browser/contract";
import { SiteBlocked } from "./web";
import type { SiteName } from "./sites";

export type Tier = "api" | "browser" | "agent";
const DEFAULT_TIERS: Tier[] = ["api", "browser"];

export function parseTiers(raw: string | undefined): Tier[] {
  if (!raw) return [...DEFAULT_TIERS];
  const allowed = new Set<Tier>(["api", "browser", "agent"]);
  const result = raw.split(",").map((part) => part.trim().toLowerCase()).filter((part): part is Tier => allowed.has(part as Tier));
  return result.length ? [...new Set(result)] : [...DEFAULT_TIERS];
}

export function tierConfig(env: Record<string, string | undefined>): Record<SiteName, Tier[]> {
  return {
    kleinanzeigen: parseTiers(env.TIERS_KLEINANZEIGEN),
    wggesucht: parseTiers(env.TIERS_WGGESUCHT),
    immoscout: parseTiers(env.TIERS_IMMOSCOUT),
  };
}

const CHALLENGE = /captcha|reese84|datadome|aws.?waf|robot(er|erprüfung| check)|access denied|challenge-platform|cf-chl-/i;
const HTML_CHALLENGE_MARKER = /<(?:form|div|script)[^>]+(?:id|class|src)=["'][^"']*(?:challenge-form|cf-challenge|challenge-platform|datadome|awswaf)[^"']*["']/i;
export function isTierBlock(response: Response, body: string): boolean {
  const contentType = response.headers.get("content-type") ?? "";
  if (response.status === 403 || response.status === 429) return true;
  if (/json/i.test(contentType)) {
    try {
      const parsed: unknown = JSON.parse(body.slice(0, 100_000));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const keys = Object.keys(parsed).map((key) => key.toLowerCase());
      return keys.some((key) => /^(?:awswaf|aws_waf|datadome|dd_challenge|captcha|challengeplatform)$/.test(key));
    } catch { return false; }
  }
  if (!/html/i.test(contentType)) return false;
  const title = body.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? "";
  return CHALLENGE.test(title) || HTML_CHALLENGE_MARKER.test(body.slice(0, 100_000));
}

export interface TieredFetcherOptions {
  api: Fetcher;
  browser?: Fetcher;
  tiers: Record<SiteName, Tier[]>;
  onTier?: (site: SiteName, tier: Tier) => void;
}

const platformOf = (url: URL): SiteName | null => {
  const host = url.hostname.toLowerCase();
  if (host === "kleinanzeigen.de" || host.endsWith(".kleinanzeigen.de")) return "kleinanzeigen";
  if (host === "wg-gesucht.de" || host.endsWith(".wg-gesucht.de")) return "wggesucht";
  if (host === "immobilienscout24.de" || host.endsWith(".immobilienscout24.de")) return "immoscout";
  return null;
};

export function createTieredFetcher(options: TieredFetcherOptions): Fetcher {
  return async (input, init) => {
    const raw = input instanceof Request ? input.url : String(input);
    let url: URL;
    try { url = new URL(raw); } catch { return options.api(input, init); }
    if (!isPlatformUrl(url.href)) return options.api(input, init);
    const site = platformOf(url);
    if (!site) return options.api(input, init);
    const configured = options.tiers[site];
    const tiers = configured.filter((tier) => tier !== "agent");
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      const first = tiers[0] ?? "api";
      const response = first === "browser" && options.browser
        ? await options.browser(input, init)
        : await options.api(input, init);
      options.onTier?.(site, first === "browser" && options.browser ? "browser" : "api");
      return response;
    }
    let lastBlock: Response | null = null;
    let apiError: unknown = null;
    for (const tier of tiers.length ? tiers : ["api" as const]) {
      if (tier === "browser" && !options.browser) continue;
      try {
        const response = tier === "browser" ? await options.browser!(input, init) : await options.api(input, init);
        if (tier === "api") {
          const body = await response.clone().text().catch(() => "");
          if (isTierBlock(response, body)) {
            lastBlock = response;
            continue;
          }
        }
        options.onTier?.(site, tier);
        return response;
      } catch (error) {
        apiError = error;
        if (tier !== "api") throw error;
      }
    }
    if (lastBlock) return lastBlock;
    if (apiError) throw apiError;
    throw new SiteBlocked("All configured access tiers are unavailable.");
  };
}

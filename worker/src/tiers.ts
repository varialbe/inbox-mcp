import type { Fetcher } from "./accountSites";
import type { AgentBackend, AgentSchemaName, AgentSchemaOutputMap } from "./agent/schemas";
import { runAgentTier } from "./agent/tools";
import { isPlatformUrl } from "./browser/contract";
import { SiteBlocked, SiteError } from "./web";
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
      if (!tiers.length && configured.includes("agent")) {
        throw new SiteBlocked("Agent tier is read-only and cannot be used for write requests.");
      }
      const first = tiers[0] ?? "api";
      const response = first === "browser" && options.browser
        ? await options.browser(input, init)
        : await options.api(input, init);
      options.onTier?.(site, first === "browser" && options.browser ? "browser" : "api");
      return response;
    }
    let lastBlock: Response | null = null;
    let apiError: unknown = null;
    const httpTiers = configured.length ? tiers : ["api" as const];
    for (const tier of httpTiers) {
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

export class AgentPendingError extends SiteError {
  constructor(message: string, readonly jobId: string) {
    super(message);
  }
}

export interface AgentFallbackConfig {
  db: D1Database;
  owner: string;
  backend?: AgentBackend;
  waitMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  run?: typeof runAgentTier;
}

export interface ReadWithAgentOptions<T, S extends AgentSchemaName = AgentSchemaName> {
  site: SiteName;
  tiers: Record<SiteName, Tier[]>;
  readOnly: boolean;
  primary: () => Promise<T>;
  agent?: AgentFallbackConfig;
  task: string;
  schemaName: S;
  mapResult: (data: AgentSchemaOutputMap[S]) => T;
  onTier?: (site: SiteName, tier: Tier) => void;
  shouldFallback?: (error: unknown) => boolean;
}

export function shouldFallbackToAgent(error: unknown): boolean {
  return error instanceof SiteBlocked;
}

/**
 * Runs a read operation through the configured primary tiers (api/browser) and,
 * only for read-only tasks when "agent" is configured in TIERS_<PLATFORM>,
 * falls back to runAgentTier as the optional final stage.
 */
export async function readWithAgentFallback<T, S extends AgentSchemaName>(
  options: ReadWithAgentOptions<T, S>,
): Promise<T> {
  try {
    return await options.primary();
  } catch (error) {
    const allowed = options.readOnly
      && options.tiers[options.site].includes("agent")
      && Boolean(options.agent)
      && (options.shouldFallback ?? shouldFallbackToAgent)(error);
    if (!allowed || !options.agent) throw error;

    const runner = options.agent.run ?? runAgentTier;
    const outcome = await runner({
      db: options.agent.db,
      owner: options.agent.owner,
      platform: options.site,
      task: options.task,
      schemaName: options.schemaName,
      backend: options.agent.backend,
      waitMs: options.agent.waitMs,
      timeoutMs: options.agent.timeoutMs,
      pollMs: options.agent.pollMs,
      now: options.agent.now,
    });

    if (outcome.status === "completed") {
      options.onTier?.(options.site, "agent");
      return options.mapResult(outcome.data as AgentSchemaOutputMap[S]);
    }
    if (outcome.status === "failed" || outcome.status === "timeout") {
      throw new SiteBlocked(`Agent fallback failed: ${outcome.error}`);
    }
    throw new AgentPendingError(
      `Agent fallback job ${outcome.job_id} is still ${outcome.status}; call agent_result(job_id="${outcome.job_id}") to retrieve the result.`,
      outcome.job_id,
    );
  }
}

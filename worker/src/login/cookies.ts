import { syncPageUserAgent } from "./userAgent";
import { chromium } from "playwright-core";
import {
  cookiesFromExport, IS24_HOST, IS24_SSO_HOST, KA_HOST, kaFetchUserId, kaStateFromImport,
  WG_HOST, wgSessionFromCookies, type Fetcher, type Is24State, type KaState, type WgState,
} from "../accountSites";
import type { SiteName } from "../sites";
import { SiteError } from "../web";
import type { BrowserClient } from "./browserClient";

export const DEFAULT_CDP_URL = "http://browser:9222";

export const CDP_COOKIE_URLS = [
  "https://www.kleinanzeigen.de",
  "https://www.wg-gesucht.de",
  "https://www.immobilienscout24.de",
  "https://sso.immobilienscout24.de",
] as const;

export const BOT_PROTECTION_COOKIES = /^(aws-waf-token|reese84|datadome|incap_ses_\w*|visid_incap_\w*|_abck|bm_\w+|ak_bmsc)$/i;

const SITE_BASE_DOMAINS: Record<SiteName, string> = {
  kleinanzeigen: "kleinanzeigen.de",
  wggesucht: "wg-gesucht.de",
  immoscout: "immobilienscout24.de",
};

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

export interface ExportCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expirationDate?: number;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface CdpBrowserContextLike {
  cookies(urls?: string | string[]): Promise<CdpCookie[]>;
}

export interface CdpBrowserLike {
  contexts(): CdpBrowserContextLike[];
  /** Playwright connectOverCDP exposes close() which closes the WebSocket transport only; mocks may provide disconnect(). */
  disconnect?(): Promise<void>;
  close?(): Promise<void>;
}

export type ConnectOverCdp = (endpointUrl: string) => Promise<CdpBrowserLike>;

export interface HarvestSaveDeps {
  fetcher: Fetcher;
  now: () => number;
  kaVersion?: string;
  saveWg(state: WgState): Promise<void>;
  saveKa(state: KaState): Promise<void>;
  saveIs24(state: Is24State): Promise<void>;
}

export interface SiteHarvestResult {
  saved: boolean;
  skipped?: boolean;
  reason?: string;
}

export interface HarvestDeps extends HarvestSaveDeps {
  browser: BrowserClient;
  cdpUrl?: string;
  connectOverCDP?: ConnectOverCdp;
  /** Test hook; defaults to reading /json/version from the CDP endpoint. */
  syncUserAgent?: (cdpUrl: string) => Promise<boolean>;
  accountStatus: () => Promise<Record<string, unknown>>;
}

export interface HarvestOutcome {
  harvest: Record<SiteName, SiteHarvestResult>;
  status: Record<string, unknown>;
}

export function isBotProtectionCookie(name: string): boolean {
  return BOT_PROTECTION_COOKIES.test(name.trim());
}

export function matchesSiteDomain(domain: string, site: SiteName): boolean {
  const clean = domain.replace(/^\./, "").toLowerCase().trim();
  const base = SITE_BASE_DOMAINS[site];
  return clean === base || clean.endsWith(`.${base}`);
}

export function cdpCookiesToExport(cookies: readonly CdpCookie[], site: SiteName): ExportCookie[] {
  const out: ExportCookie[] = [];
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" || typeof cookie.domain !== "string") continue;
    const name = cookie.name.trim();
    if (!name || isBotProtectionCookie(name)) continue;
    if (!matchesSiteDomain(cookie.domain, site)) continue;
    const entry: ExportCookie = {
      name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || "/",
    };
    if (typeof cookie.expires === "number" && Number.isFinite(cookie.expires) && cookie.expires > 0) {
      entry.expirationDate = cookie.expires;
    }
    if (typeof cookie.httpOnly === "boolean") entry.httpOnly = cookie.httpOnly;
    if (typeof cookie.secure === "boolean") entry.secure = cookie.secure;
    out.push(entry);
  }
  return out;
}

export function cdpCookiesToSetupJson(cookies: readonly CdpCookie[], site: SiteName): string {
  return JSON.stringify(cdpCookiesToExport(cookies, site));
}

async function disconnectCdpBrowser(browser: CdpBrowserLike): Promise<void> {
  // Never close contexts or send Browser.close to the user's browser.
  // On Playwright's connectOverCDP handle, close() only closes the CDP WebSocket transport;
  // if an adapter/mock exposes disconnect(), prefer it.
  if (typeof browser.disconnect === "function") {
    await browser.disconnect();
    return;
  }
  if (typeof browser.close === "function") {
    await browser.close();
  }
}

export async function saveHarvestedCookies(
  cookies: readonly CdpCookie[],
  deps: HarvestSaveDeps,
  only?: readonly SiteName[],
): Promise<Record<SiteName, SiteHarvestResult>> {
  const io = { fetcher: deps.fetcher, now: deps.now };
  const results: Record<SiteName, SiteHarvestResult> = {
    kleinanzeigen: { saved: false, skipped: true },
    wggesucht: { saved: false, skipped: true },
    immoscout: { saved: false, skipped: true },
  };

  for (const site of ["kleinanzeigen", "wggesucht", "immoscout"] as const) {
    if (only && !only.includes(site)) continue;
    const exported = cdpCookiesToExport(cookies, site);
    if (!exported.length) {
      results[site] = { saved: false, skipped: true, reason: "Keine Cookies vorhanden." };
      continue;
    }
    const jsonText = JSON.stringify(exported);
    try {
      switch (site) {
        case "kleinanzeigen": {
          const jar = cookiesFromExport(jsonText, KA_HOST);
          const access = jar.get("access_token");
          if (!access) throw new SiteError("Kein access_token-Cookie für www.kleinanzeigen.de gefunden.");
          const userId = await kaFetchUserId(io, deps.kaVersion, jar);
          await deps.saveKa({
            ...kaStateFromImport({ access_token: access, refresh_token: jar.get("refresh_token"), user_id: userId }),
            cookies: jar.header,
          });
          break;
        }
        case "wggesucht":
          await deps.saveWg(await wgSessionFromCookies(io, cookiesFromExport(jsonText, WG_HOST)));
          break;
        case "immoscout": {
          const web = cookiesFromExport(jsonText, IS24_HOST);
          const sso = cookiesFromExport(jsonText, IS24_SSO_HOST);
          if (!web.header && !sso.header) throw new SiteError("Keine gültigen Cookies für immobilienscout24.de gefunden.");
          await deps.saveIs24({
            cookies: web.header,
            sso_cookies: sso.header,
            user_id: "",
            saved_at: new Date(deps.now()).toISOString(),
          });
          break;
        }
      }
      results[site] = { saved: true };
    } catch (error) {
      results[site] = {
        saved: false,
        skipped: false,
        reason: error instanceof SiteError ? error.message : "Sitzung konnte nicht gespeichert werden.",
      };
    }
  }

  return results;
}

export async function harvestBrowserCookies(deps: HarvestDeps): Promise<HarvestOutcome> {
  const cdpUrl = deps.cdpUrl || DEFAULT_CDP_URL;
  const connect: ConnectOverCdp = deps.connectOverCDP ?? ((url) => chromium.connectOverCDP(url) as Promise<CdpBrowserLike>);

  await deps.browser.setMode("service");
  // Cookie-bearing requests must look exactly like the login browser, otherwise WG-Gesucht ends the session.
  if (!(await (deps.syncUserAgent ?? ((url: string) => syncPageUserAgent(url)))(cdpUrl))) {
    throw new Error("User-Agent des Login-Browsers nicht lesbar – Übernahme abgebrochen, damit keine Sitzung beendet wird.");
  }
  let cookies: CdpCookie[] = [];
  let browserHandle: CdpBrowserLike | null = null;
  try {
    browserHandle = await connect(cdpUrl);
    const contexts = browserHandle.contexts();
    if (!contexts.length) throw new Error("Browser hat keinen aktiven Kontext.");
    cookies = await contexts[0].cookies([...CDP_COOKIE_URLS]);
  } finally {
    if (browserHandle) {
      await disconnectCdpBrowser(browserHandle).catch(() => undefined);
    }
  }

  const harvest = await saveHarvestedCookies(cookies, deps);
  const status = await deps.accountStatus();
  return { harvest, status };
}

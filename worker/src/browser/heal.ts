import { chromium, type Browser, type Page } from "playwright-core";
import { isPlatformUrl } from "./contract";
import { pacePlatformNavigation } from "./limiter";
import { CDP_COOKIE_URLS, saveHarvestedCookies, type CdpCookie, type HarvestSaveDeps } from "../login/cookies";
import type { SiteName } from "../sites";

/**
 * Self-healing for platform sessions.
 *
 * The server keeps its own copy of each site's cookies. When a site ends that copy, the persistent
 * login Chrome (its profile lives on disk) is often still signed in, because there the site's own
 * JavaScript renews tokens. Healing opens the site's inbox in that Chrome, lets the page settle and
 * copies the resulting cookies back into the vault, so nobody has to sign in again.
 */

export type HealResult = "healed" | "browser_logged_out" | "busy" | "error";

export const HEAL_INBOX_URLS: Record<SiteName, string> = {
  kleinanzeigen: "https://www.kleinanzeigen.de/m-nachrichten.html",
  wggesucht: "https://www.wg-gesucht.de/nachrichten.html",
  immoscout: "https://www.immobilienscout24.de/nachrichten-manager/",
};

/** Decides from the settled inbox page whether the browser is still signed in. */
export function looksSignedIn(site: SiteName, finalUrl: string, html: string): boolean {
  let url: URL;
  try { url = new URL(finalUrl); } catch { return false; }
  const path = url.pathname.toLowerCase();
  if (/einloggen|login|anmelden|registrier/.test(path) || /^(sso|login)\./.test(url.hostname)) return false;
  switch (site) {
    case "wggesucht":
      return path.startsWith("/nachrichten") && /data-csrf_token=|name=["']csrf_token["']/.test(html);
    case "kleinanzeigen":
      return path.startsWith("/m-nachrichten");
    case "immoscout":
      return url.hostname === "www.immobilienscout24.de" && path.startsWith("/nachrichten-manager");
  }
}

export interface HealOptions {
  cdpUrl?: string;
  isBusy?: () => Promise<boolean> | boolean;
  connect?: (url: string) => Promise<Pick<Browser, "contexts" | "close">>;
  save: HarvestSaveDeps;
  settleMs?: number;
  log?: (line: string) => void;
}

async function settle(page: Page, settleMs: number): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: settleMs }).catch(() => undefined);
}

export async function healFromBrowser(sites: SiteName[], options: HealOptions): Promise<Partial<Record<SiteName, HealResult>>> {
  const out: Partial<Record<SiteName, HealResult>> = {};
  if (!sites.length) return out;
  if (await options.isBusy?.()) {
    for (const site of sites) out[site] = "busy";
    return out;
  }
  const connect = options.connect ?? ((url: string) => chromium.connectOverCDP(url));
  let browser: Pick<Browser, "contexts" | "close"> | null = null;
  try {
    browser = await connect(options.cdpUrl || "http://browser-internal:9222");
    const context = browser.contexts()[0];
    if (!context) throw new Error("CDP browser has no active context");
    for (const site of sites) {
      const target = HEAL_INBOX_URLS[site];
      let page: Page | null = null;
      try {
        await pacePlatformNavigation(target);
        page = await context.newPage();
        // Only the platform's own pages may be navigated to; sub-resources run as in normal browsing
        // so that the site's own token renewal can happen.
        await page.route("**/*", (route) => {
          const request = route.request();
          if (request.isNavigationRequest() && request.frame() === page!.mainFrame() && !isPlatformUrl(request.url())) {
            return route.abort();
          }
          return route.continue();
        });
        page.on("download", (download) => { void download.cancel().catch(() => undefined); });
        await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await settle(page, options.settleMs ?? 15_000);
        const html = await page.content();
        if (!looksSignedIn(site, page.url(), html)) {
          out[site] = "browser_logged_out";
          continue;
        }
        const cookies = await context.cookies([...CDP_COOKIE_URLS]) as CdpCookie[];
        const saved = await saveHarvestedCookies(cookies, options.save, [site]);
        out[site] = saved[site]?.saved ? "healed" : "error";
        if (!saved[site]?.saved) options.log?.(`heal save failed site=${site} reason=${saved[site]?.reason ?? "unknown"}`);
      } catch (error) {
        out[site] = "error";
        options.log?.(`heal error site=${site} ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`);
      } finally {
        await page?.close().catch(() => undefined);
      }
    }
  } catch (error) {
    for (const site of sites) out[site] ??= "error";
    options.log?.(`heal connect error ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`);
  } finally {
    // On a connectOverCDP handle close() only drops the CDP connection; Chrome keeps running.
    await browser?.close().catch(() => undefined);
  }
  return out;
}

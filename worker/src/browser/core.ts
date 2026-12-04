import { chromium, type Browser, type Page } from "playwright-core";
import { BrowserBusy, BrowseRefused, isPlatformUrl, type BrowseCore, type PageLink, type PageSnapshot } from "./contract";
import { pacePlatformNavigation } from "./limiter";

export function shouldAllowRequest(method: string, url: string, isMainFrameNavigation: boolean): boolean {
  if (!isPlatformUrl(url)) return false;
  const verb = method.toUpperCase();
  // Third-party resources (CDNs, tracking, consent widgets) are deliberately blocked.
  if (verb === "HEAD" || verb !== "GET") return false;
  return !isMainFrameNavigation || verb === "GET";
}

export interface BrowserCoreOptions {
  cdpUrl?: string;
  isBusy?: () => Promise<boolean> | boolean;
  connect?: (url: string) => Promise<Pick<Browser, "contexts">>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_CDP_URL = "http://browser-internal:9222";
const NAV_TIMEOUT = 25_000;
const TOTAL_TIMEOUT = 40_000;
const MAX_TEXT = 20_000;

export function createBrowseCore(options: BrowserCoreOptions = {}): BrowseCore {
  let browser: Pick<Browser, "contexts"> | null = null;
  let connecting: Promise<Pick<Browser, "contexts">> | null = null;
  const connect = options.connect ?? (async (url) => chromium.connectOverCDP(url));

  async function getContext() {
    try {
      if (!browser) {
        connecting ??= connect(options.cdpUrl || DEFAULT_CDP_URL);
        browser = await connecting;
        connecting = null;
      }
      const context = browser.contexts()[0];
      if (!context) throw new Error("CDP browser has no active context");
      return context;
    } catch (error) {
      browser = null;
      connecting = null;
      throw error;
    }
  }

  async function busy(): Promise<void> {
    if (await options.isBusy?.()) throw new BrowserBusy("Login läuft gerade");
  }

  async function newPage(): Promise<Page> {
    await busy();
    const context = await getContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const request = route.request();
      const mainNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame();
      if (shouldAllowRequest(request.method(), request.url(), mainNavigation)) return route.continue();
      return route.abort();
    });
    page.on("download", (download) => { void download.cancel().catch(() => undefined); });
    return page;
  }

  async function navigate(url: string, snapshot: boolean): Promise<PageSnapshot | Uint8Array> {
    if (!isPlatformUrl(url)) throw new BrowseRefused("Only platform URLs can be opened.");
    const started = Date.now();
    await pacePlatformNavigation(url, options.now, options.sleep);
    const page = await newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 1600 });
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      const finalUrl = page.url();
      if (!isPlatformUrl(finalUrl)) throw new BrowseRefused("Navigation left the allowed platform domains.");
      if (Date.now() - started > TOTAL_TIMEOUT) throw new BrowseRefused("Browser operation timed out.");
      if (!snapshot) return new Uint8Array(await page.screenshot({ type: "png", fullPage: false, timeout: TOTAL_TIMEOUT }));
      const title = await page.title();
      const rawText = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
      const normalized = rawText.replace(/\s+/g, " ").trim();
      const text = normalized.slice(0, MAX_TEXT);
      const rawLinks = await (page.locator("a[href]") as any).evaluateAll((anchors: any[]) => anchors.map((anchor: any) => ({
        text: (anchor.textContent ?? "").replace(/\s+/g, " ").trim(), href: anchor.href,
      }))) as Array<{ text: string; href: string }>;
      const links: PageLink[] = rawLinks.filter((link) => isPlatformUrl(link.href)).slice(0, 200)
        .map((link, index) => ({ index, text: link.text.slice(0, 500), href: link.href }));
      return { url: finalUrl, title, text, truncated: normalized.length > MAX_TEXT, links };
    } catch (error) {
      if (error instanceof BrowseRefused || error instanceof BrowserBusy) throw error;
      if (/closed|disconnected|target.*destroyed/i.test(error instanceof Error ? error.message : "")) browser = null;
      throw error;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  return {
    open: (url) => navigate(url, true) as Promise<PageSnapshot>,
    screenshot: (url) => navigate(url, false) as Promise<Uint8Array>,
    async followLink(fromUrl, index) {
      const first = await this.open(fromUrl);
      const link = first.links.find((candidate) => candidate.index === index);
      if (!link || !isPlatformUrl(link.href)) throw new BrowseRefused("Link index was not present on the page.");
      return this.open(link.href);
    },
  };
}

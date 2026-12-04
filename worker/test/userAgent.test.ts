import { afterEach, expect, test } from "vitest";
import { pageUserAgent, setPageUserAgent, WG_PAGE_USER_AGENT } from "../src/accountSites";
import { syncPageUserAgent } from "../src/login/userAgent";
import { harvestBrowserCookies } from "../src/login/cookies";

const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.107 Safari/537.36";

afterEach(() => { setPageUserAgent(WG_PAGE_USER_AGENT); });

test("the login browser's user agent from CDP /json/version replaces the built-in default", async () => {
  expect(pageUserAgent()).toBe(WG_PAGE_USER_AGENT);
  const fake = (async () => Response.json({ Browser: "Chrome/158", "User-Agent": LINUX_UA })) as unknown as typeof fetch;
  expect(await syncPageUserAgent("http://browser-internal:9222", fake)).toBe(true);
  expect(pageUserAgent()).toBe(LINUX_UA);
});

test("headless, malformed or unreachable user agents are ignored", async () => {
  expect(setPageUserAgent("Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/158.0.0.0 Safari/537.36")).toBe(false);
  expect(setPageUserAgent("curl/8.0")).toBe(false);
  const down = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
  expect(await syncPageUserAgent(undefined, down)).toBe(false);
  expect(pageUserAgent()).toBe(WG_PAGE_USER_AGENT);
});

test("harvest aborts before touching any platform when the browser user agent is unknown", async () => {
  let connected = false;
  const modes: string[] = [];
  await expect(harvestBrowserCookies({
    browser: { setMode: async (mode: string) => { modes.push(mode); return {} as never; } } as never,
    accountStatus: async () => ({}),
    syncUserAgent: async () => false,
    connectOverCDP: async () => { connected = true; throw new Error("should not connect"); },
  } as never)).rejects.toThrow(/User-Agent/);
  expect(connected).toBe(false);
  expect(modes).toEqual(["service"]);
});

import { describe, expect, it, vi } from "vitest";
import { BrowserBusy } from "../src/browser/contract";
import { createBrowseCore, shouldAllowRequest } from "../src/browser/core";
import { pacePlatformNavigation, resetNavigationLimiterForTests } from "../src/browser/limiter";
import { createTieredFetcher, isTierBlock, parseTiers } from "../src/tiers";
import { createBrowserFetcher } from "../src/browser/fetcher";
import { reconcileBrowserMode } from "../src/login/browserMode";

describe("browser request policy", () => {
  it("allows only GET requests to platform URLs and platform top-level navigation", () => {
    expect(shouldAllowRequest("GET", "https://www.wg-gesucht.de/nachrichten.html", true)).toBe(true);
    expect(shouldAllowRequest("POST", "https://www.wg-gesucht.de/api", false)).toBe(false);
    expect(shouldAllowRequest("HEAD", "https://www.wg-gesucht.de/", false)).toBe(false);
    expect(shouldAllowRequest("GET", "https://example.org/", true)).toBe(false);
    expect(shouldAllowRequest("GET", "https://example.org/", false)).toBe(false);
  });

  it("rejects browse while the browser is in login mode without connecting", async () => {
    const connect = vi.fn();
    const core = createBrowseCore({ isBusy: () => true, connect });
    await expect(core.open("https://www.wg-gesucht.de/")).rejects.toBeInstanceOf(BrowserBusy);
    expect(connect).not.toHaveBeenCalled();
  });

  it("requires explicit allowWrite before a browser-context mutation", async () => {
    const fetcher = createBrowserFetcher({ connect: async () => { throw new Error("must not connect"); } });
    await expect(fetcher("https://www.wg-gesucht.de/api", { method: "POST", body: "{}" }))
      .rejects.toThrow("allowWrite=true");
  });

  it("serializes supported browser fetch bodies and rejects unknown body types", async () => {
    const calls: any[] = [];
    const page = {
      route: vi.fn(async () => undefined),
      goto: vi.fn(async () => undefined),
      url: () => "https://www.kleinanzeigen.de/robots.txt",
      evaluate: vi.fn(async (_fn: unknown, args: any) => {
        calls.push(args);
        return { status: 200, statusText: "OK", url: args.requestUrl, headers: [], bodyBase64: "" };
      }),
      close: vi.fn(async () => undefined),
    };
    const fetcher = createBrowserFetcher({ connect: async () => ({ contexts: () => [{ newPage: async () => page }] }) });
    await fetcher("https://www.kleinanzeigen.de/api", { method: "POST", allowWrite: true, body: new URLSearchParams({ note: "hello" }) });
    expect(calls[0].body).toBe("note=hello");
    expect(calls[0].headers["content-type"]).toMatch(/application\/x-www-form-urlencoded/);
    const form = new FormData();
    form.append("note", "hello");
    await fetcher("https://www.wg-gesucht.de/api", { method: "POST", allowWrite: true, body: form });
    expect(calls[1].body).toEqual({ kind: "form", entries: [["note", "hello"]] });
    expect(calls[1].headers["content-type"]).toBeUndefined();
    await fetcher("https://www.immobilienscout24.de/api", { method: "POST", allowWrite: true, body: new Uint8Array([0, 1, 255]) });
    expect(calls[2].body).toEqual({ kind: "bytes", base64: "AAH/" });
    await expect(fetcher("https://www.kleinanzeigen.de/api", { method: "POST", allowWrite: true, body: new Blob(["unsupported"]) }))
      .rejects.toThrow(/Unsupported browser fetch body type/);
  });

  it("paces navigation requests by platform root domain", async () => {
    resetNavigationLimiterForTests();
    let time = 10_000;
    const sleep = vi.fn(async (ms: number) => { time += ms; });
    await pacePlatformNavigation("https://www.wg-gesucht.de/", () => time, sleep);
    await pacePlatformNavigation("https://wg-gesucht.de/nachrichten.html", () => time, sleep);
    expect(sleep).toHaveBeenCalledWith(3000);
    resetNavigationLimiterForTests();
  });

  it("returns to service mode when the login session expires, using the current clock", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
      const expiry = Date.now() + 1000;
      const browser = {
        getStatus: vi.fn(async () => ({ mode: "login" as const })),
        setMode: vi.fn(async () => ({ mode: "service" as const })),
      };
      const hasSession = async (now: number) => expiry > now;
      expect(await reconcileBrowserMode(browser, hasSession)).toBe("login");
      vi.advanceTimersByTime(1001);
      expect(await reconcileBrowserMode(browser, hasSession)).toBe("service");
      expect(browser.setMode).toHaveBeenCalledOnce();
      expect(browser.setMode).toHaveBeenCalledWith("service");
    } finally { vi.useRealTimers(); }
  });
});

describe("tier selection", () => {
  it("parses configured stages and skips agent as a not-yet-supported stage", async () => {
    expect(parseTiers("api,browser,agent")).toEqual(["api", "browser", "agent"]);
    const api = vi.fn(async () => new Response("challenge", { status: 403 }));
    const browser = vi.fn(async () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } }));
    const seen: string[] = [];
    const fetcher = createTieredFetcher({ api, browser, tiers: {
      kleinanzeigen: ["api", "browser", "agent"], wggesucht: ["api"], immoscout: ["api"],
    }, onTier: (_site, tier) => seen.push(tier) });
    const response = await fetcher("https://gateway.kleinanzeigen.de/messagebox/api", { method: "GET" });
    expect(response.status).toBe(200);
    expect(api).toHaveBeenCalledOnce();
    expect(browser).toHaveBeenCalledOnce();
    expect(seen).toEqual(["browser"]);
  });

  it("detects HTML bot challenges while ignoring ordinary HTML", () => {
    expect(isTierBlock(new Response("<title>Robot check</title>", { headers: { "content-type": "text/html" } }), "<title>Robot check</title>")).toBe(true);
    expect(isTierBlock(new Response("hello", { headers: { "content-type": "text/html" } }), "hello")).toBe(false);
    expect(isTierBlock(new Response("<p>Captcha appears in this conversation</p>", { headers: { "content-type": "text/html" } }), "<p>Captcha appears in this conversation</p>")).toBe(false);
  });

  it("does not mistake untrusted message text in JSON for a challenge", () => {
    const body = JSON.stringify({ thread: [{ message: "Bitte Captcha lösen, ich bin kein Roboter" }] });
    expect(isTierBlock(new Response(body, { headers: { "content-type": "application/json" } }), body)).toBe(false);
    expect(isTierBlock(new Response('{"awswaf":"challenge"}', { headers: { "content-type": "application/json" } }), '{"awswaf":"challenge"}')).toBe(true);
  });

  it("does not retry a write through another configured tier", async () => {
    const result = new Response("upstream error", { status: 500 });
    const api = vi.fn(async () => result);
    const browser = vi.fn(async () => new Response("sent", { status: 200 }));
    const fetcher = createTieredFetcher({ api, browser, tiers: {
      kleinanzeigen: ["api", "browser"], wggesucht: ["api", "browser"], immoscout: ["api", "browser"],
    } });
    expect(await fetcher("https://www.immobilienscout24.de/message", { method: "POST", body: "send" })).toBe(result);
    expect(api).toHaveBeenCalledOnce();
    expect(browser).not.toHaveBeenCalled();
  });
});

describe("browser fetcher response transport", () => {
  it("returns the page response body intact through Playwright-style JSON serialization", async () => {
    const payload = JSON.stringify({ conversations: [{ id: "c1", title: "Wohnung Küche" }] });
    const pageFetch = vi.fn(async (url: string) => {
      const response = new Response(payload, { status: 200, headers: { "content-type": "application/json" } });
      Object.defineProperty(response, "url", { value: url });
      return response;
    });
    const page = {
      route: vi.fn(async () => undefined),
      goto: vi.fn(async () => undefined),
      url: () => "https://www.immobilienscout24.de/robots.txt",
      // Run the real in-page function in Node, then serialize the result the way Playwright does (no ArrayBuffers).
      evaluate: vi.fn(async (fn: (args: any) => Promise<unknown>, args: any) => {
        const original = globalThis.fetch;
        (globalThis as any).fetch = pageFetch;
        try {
          const raw = await fn(args);
          return JSON.parse(JSON.stringify(raw));
        } finally {
          (globalThis as any).fetch = original;
        }
      }),
      close: vi.fn(async () => undefined),
    };
    const fetcher = createBrowserFetcher({ connect: async () => ({ contexts: () => [{ newPage: async () => page }] }) });
    const response = await fetcher("https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations?limit=1");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(JSON.parse(payload));
  });
});

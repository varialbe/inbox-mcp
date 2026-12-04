import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer as createTcpServer, type Socket } from "node:net";
import { expect, test } from "vitest";

import { AccountService } from "../src/accounts";
import { accountInputs, registerAccountTools } from "../src/accountTools";
import {
  cdpCookiesToExport, createBrowserClient, d1LoginStore, durableLoginStore, handleLogin,
  handleVncUpgrade, harvestBrowserCookies, isAllowedBrowserUrl, LOGIN_LINK_TTL_SECONDS,
  LOGIN_SESSION_TTL_SECONDS, mintLoginLink, saveHarvestedCookies, type BrowserClient, type CdpCookie,
} from "../src/login";
import { hashToken } from "../src/setup";
import { FailedAuthThrottle, FAILURES_PER_WINDOW } from "../src/throttle";
import { unseal } from "../src/vault";
import { fakeD1 } from "./helpers/d1";
import { fakeJwt, memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";
import { McpServer } from "@modelcontextprotocol/server";

const SECRET = "s".repeat(40);
const BASE_URL = "https://inbox.example.test";

function createFakeBrowser(calls: string[] = []): BrowserClient {
  let mode: "login" | "service" = "login";
  return {
    async setMode(next) {
      mode = next;
      calls.push(`mode:${next}`);
      return { mode, chrome_pid: 1234, running: true, uptime_seconds: 5 };
    },
    async getStatus() {
      calls.push("status");
      return { mode, chrome_pid: 1234, running: true, uptime_seconds: 5 };
    },
    async openUrl(url) {
      const checked = isAllowedBrowserUrl(url);
      if (!checked) throw new Error("URL blocked");
      calls.push(`open:${checked}`);
    },
  };
}

function makeDeps(options: {
  useD1?: boolean;
  verifyOwner?: (pw: string, code: string) => Promise<boolean>;
  answers?: Parameters<typeof scriptedFetch>[0];
} = {}) {
  const storage = memoryStorage();
  const d1 = options.useD1 ? fakeD1() : null;
  const store = d1 ? d1LoginStore(d1.db) : durableLoginStore(storage);
  const clock = { at: 5_000_000_000 };
  const { fetcher, calls: fetchCalls } = scriptedFetch(options.answers ?? (() => ({ status: 500 })));
  const accountService = new AccountService({
    storage,
    index: memoryIndex(),
    label: "owner",
    secret: SECRET,
    baseUrl: BASE_URL,
    fetcher,
    now: () => clock.at,
    db: d1?.db,
    loginStore: store,
  });
  const browserCalls: string[] = [];
  const browser = createFakeBrowser(browserCalls);
  const throttle = new FailedAuthThrottle(() => clock.at);
  const deps = {
    store,
    throttle,
    verifyOwner: options.verifyOwner ?? (async (pw, code) => pw === "correct-horse" && code === "123456"),
    browser,
    accountStatus: () => accountService.status(),
    harvestDeps: accountService.harvestDeps(),
    now: () => clock.at,
  };
  return { storage, d1, store, clock, fetcher, fetchCalls, accountService, browserCalls, throttle, deps };
}

test("mintLoginLink creates 32-byte base64url link, stores only SHA-256 hash, expires after 15 min, and is single-use", async () => {
  for (const useD1 of [false, true]) {
    const { storage, d1, store, clock } = makeDeps({ useD1 });
    const minted = await mintLoginLink({ store, baseUrl: BASE_URL, now: () => clock.at });
    expect(minted.url).toMatch(/^https:\/\/inbox\.example\.test\/login\/[A-Za-z0-9_-]{43}$/);
    expect(minted.expires_in_seconds).toBe(LOGIN_LINK_TTL_SECONDS);

    const token = minted.url.split("/login/")[1];
    const hash = await hashToken(token);
    if (d1) {
      const rows = d1.raw.prepare("SELECT sha256 FROM login_links").all() as Array<{ sha256: string }>;
      expect(rows.map((r) => r.sha256)).toEqual([hash]);
    } else {
      expect([...storage.data.keys()]).toEqual([`login-link:${hash}`]);
    }

    // Valid before expiry
    expect(await store.hasLink(hash, clock.at)).toBe(true);
    // Consumed once
    expect(await store.consumeLink(hash, clock.at)).toBe(true);
    expect(await store.consumeLink(hash, clock.at)).toBe(false);

    // Expiry after 15 minutes
    const second = await mintLoginLink({ store, baseUrl: BASE_URL, now: () => clock.at });
    const secondHash = await hashToken(second.url.split("/login/")[1]);
    clock.at += LOGIN_LINK_TTL_SECONDS * 1000 + 1;
    expect(await store.hasLink(secondHash, clock.at)).toBe(false);
    expect(await store.consumeLink(secondHash, clock.at)).toBe(false);
  }
});

test("gate enforces verifyOwnerLogin, issues HttpOnly/Secure/SameSite=Strict/Path=/login cookie, consumes link, and throttles failures", async () => {
  const { deps, store, clock, storage } = makeDeps();
  const minted = await mintLoginLink({ store, baseUrl: BASE_URL, now: () => clock.at });

  // GET gate shows password + TOTP form without inline scripts
  const getGate = await handleLogin(new Request(minted.url), deps);
  expect(getGate.status).toBe(200);
  const gateHtml = await getGate.text();
  expect(gateHtml).toContain('name="password"');
  expect(gateHtml).toContain('name="code"');
  expect(gateHtml).not.toMatch(/<script/i);
  expect(getGate.headers.get("Content-Security-Policy")).toContain("default-src 'none'");

  // Wrong credentials fail and count toward throttle; link stays unconsumed until success or expiry
  const badPost = await handleLogin(new Request(minted.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "198.51.100.2" },
    body: "password=wrong&code=000000",
  }), deps);
  expect(badPost.status).toBe(401);

  // Valid login consumes link and issues session cookie
  const okPost = await handleLogin(new Request(minted.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "198.51.100.3" },
    body: "password=correct-horse&code=123456",
  }), deps);
  expect(okPost.status).toBe(303);
  expect(okPost.headers.get("Location")).toBe("/login");
  const setCookie = okPost.headers.get("Set-Cookie") ?? "";
  expect(setCookie).toMatch(/^inbox_login=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/login; Max-Age=1800$/);

  // Server stores only hash of session ID
  const sessionId = setCookie.split(";")[0].split("=")[1];
  const sessionHash = await hashToken(sessionId);
  expect(storage.data.has(`login-session:${sessionHash}`)).toBe(true);
  expect(storage.data.has(`login-session:${sessionId}`)).toBe(false);

  // Link cannot be reused after successful login
  expect((await handleLogin(new Request(minted.url), deps)).status).toBe(404);
  expect((await handleLogin(new Request(minted.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "password=correct-horse&code=123456",
  }), deps)).status).toBe(404);

  // Workspace requires valid cookie
  expect((await handleLogin(new Request(`${BASE_URL}/login`), deps)).status).toBe(401);
  const workspace = await handleLogin(new Request(`${BASE_URL}/login`, {
    headers: { Cookie: `inbox_login=${sessionId}` },
  }), deps);
  expect(workspace.status).toBe(200);
  const wsHtml = await workspace.text();
  expect(wsHtml).toContain("Login-Seite öffnen");
  expect(wsHtml).toContain("Fertig – Sitzungen übernehmen");
  expect(workspace.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
  expect(workspace.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");

  // Session expires after 30 minutes
  clock.at += LOGIN_SESSION_TTL_SECONDS * 1000 + 1;
  expect((await handleLogin(new Request(`${BASE_URL}/login`, {
    headers: { Cookie: `inbox_login=${sessionId}` },
  }), deps)).status).toBe(401);

  // Repeated failed attempts trigger 429 throttle
  const minted2 = await mintLoginLink({ store, baseUrl: BASE_URL, now: () => clock.at });
  for (let i = 0; i < FAILURES_PER_WINDOW; i++) {
    const r = await handleLogin(new Request(minted2.url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "198.51.100.9" },
      body: "password=nope&code=111111",
    }), deps);
    expect(r.status).toBe(i === FAILURES_PER_WINDOW - 1 ? 429 : 401);
  }
  const blocked = await handleLogin(new Request(minted2.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "198.51.100.9" },
    body: "password=correct-horse&code=123456",
  }), deps);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
});

test("bundled noVNC assets are served from local node_modules without traversal", async () => {
  const { deps } = makeDeps();
  const rfb = await handleLogin(new Request(`${BASE_URL}/login/assets/novnc/core/rfb.js`), deps);
  expect(rfb.status).toBe(200);
  expect(rfb.headers.get("Content-Type")).toContain("javascript");
  expect(await rfb.text()).toContain("class RFB");

  const loginJs = await handleLogin(new Request(`${BASE_URL}/login/assets/login.js`), deps);
  expect(loginJs.status).toBe(200);
  expect(await loginJs.text()).toContain("/login/vnc");

  const traversal = await handleLogin(new Request(`${BASE_URL}/login/assets/novnc/core/../../package.json`), deps);
  expect(traversal.status).toBe(404);
});

test("CDP cookie conversion filters bot-protection cookies and saves all three platforms via existing setup logic", async () => {
  const kaJwt = fakeJwt({ exp: 9_000_000_000 });
  const fakeCdpCookies: CdpCookie[] = [
    // Kleinanzeigen + bot cookies
    { name: "access_token", value: kaJwt, domain: ".kleinanzeigen.de", path: "/", httpOnly: true, secure: true },
    { name: "refresh_token", value: "fake-ka-refresh", domain: ".kleinanzeigen.de", path: "/" },
    { name: "ekSession", value: "fake-ek-session", domain: "www.kleinanzeigen.de", path: "/" },
    { name: "reese84", value: "bot-reese-token", domain: ".kleinanzeigen.de", path: "/" },
    { name: "datadome", value: "bot-datadome-token", domain: ".kleinanzeigen.de", path: "/" },
    // WG-Gesucht + bot cookie
    { name: "X-Access-Token", value: "fake-wg-access", domain: ".wg-gesucht.de", path: "/" },
    { name: "X-Refresh-Token", value: "fake-wg-refresh", domain: ".wg-gesucht.de", path: "/" },
    { name: "X-Dev-Ref-No", value: "fake-wg-dev", domain: ".wg-gesucht.de", path: "/" },
    { name: "X-User-Id", value: "100001", domain: "www.wg-gesucht.de", path: "/" },
    { name: "aws-waf-token", value: "bot-waf-token", domain: ".wg-gesucht.de", path: "/" },
    // ImmoScout24 web + sso + bot cookies
    { name: "is24_session", value: "fake-is24-web", domain: ".immobilienscout24.de", path: "/" },
    { name: "sso_token", value: "fake-is24-sso", domain: "sso.immobilienscout24.de", path: "/" },
    { name: "aws-waf-token", value: "bot-is24-waf", domain: ".immobilienscout24.de", path: "/" },
    { name: "reese84", value: "bot-is24-reese", domain: "www.immobilienscout24.de", path: "/" },
    // Unrelated domain must be ignored
    { name: "SID", value: "google-sid-should-never-be-copied", domain: ".google.com", path: "/" },
  ];

  // Bot cookies and foreign domains are stripped during export conversion
  const kaExport = cdpCookiesToExport(fakeCdpCookies, "kleinanzeigen");
  expect(kaExport.map((c) => c.name)).toEqual(["access_token", "refresh_token", "ekSession"]);
  const wgExport = cdpCookiesToExport(fakeCdpCookies, "wggesucht");
  expect(wgExport.map((c) => c.name)).toEqual(["X-Access-Token", "X-Refresh-Token", "X-Dev-Ref-No", "X-User-Id"]);
  const is24Export = cdpCookiesToExport(fakeCdpCookies, "immoscout");
  expect(is24Export.map((c) => c.name)).toEqual(["is24_session", "sso_token"]);

  const { deps, storage, browserCalls, accountService } = makeDeps({
    answers: (call) => {
      if (call.url === "https://www.kleinanzeigen.de/m-mein-profil.json") return { json: { userId: "9001" } };
      return { status: 404 };
    },
  });

  const direct = await saveHarvestedCookies(fakeCdpCookies, deps.harvestDeps);
  expect(direct).toEqual({
    kleinanzeigen: { saved: true },
    wggesucht: { saved: true },
    immoscout: { saved: true },
  });

  // Verify sealed vault entries match setup.ts format and exclude bot-protection cookies
  const kaState = await unseal<Record<string, unknown>>(SECRET, "owner", "kleinanzeigen", (await storage.get<string>("vault:kleinanzeigen"))!);
  expect(kaState).toMatchObject({ access_token: kaJwt, refresh_token: "fake-ka-refresh", user_id: "9001" });
  expect(String(kaState.cookies)).not.toMatch(/reese84|datadome/);

  const wgState = await unseal<Record<string, unknown>>(SECRET, "owner", "wggesucht", (await storage.get<string>("vault:wggesucht"))!);
  expect(wgState).toMatchObject({ access_token: "fake-wg-access", refresh_token: "fake-wg-refresh", dev_ref_no: "fake-wg-dev", user_id: "100001" });
  expect(String(wgState.cookies)).not.toContain("aws-waf-token");

  const is24State = await unseal<Record<string, unknown>>(SECRET, "owner", "immoscout", (await storage.get<string>("vault:immoscout"))!);
  expect(is24State).toMatchObject({ cookies: "is24_session=fake-is24-web", sso_cookies: "is24_session=fake-is24-web; sso_token=fake-is24-sso" });
  expect(String(is24State.cookies)).not.toMatch(/aws-waf-token|reese84/);

  // Verify full harvestBrowserCookies switches mode to service, reads cookies, disconnects (never closes context), and switches back to login
  let browserClosed = false;
  let disconnected = false;
  let contextClosed = false;
  const outcome = await harvestBrowserCookies({
    ...deps.harvestDeps,
    browser: createFakeBrowser(browserCalls),
    accountStatus: () => accountService.status(),
    syncUserAgent: async () => true,
    connectOverCDP: async () => ({
      contexts: () => [{
        cookies: async () => fakeCdpCookies,
        close: async () => { contextClosed = true; },
      } as any],
      disconnect: async () => { disconnected = true; },
      close: async () => { browserClosed = true; },
    }),
  });

  expect(browserCalls).toEqual(["mode:service"]);
  expect(disconnected).toBe(true);
  expect(browserClosed).toBe(false);
  expect(contextClosed).toBe(false);
  expect(outcome.harvest.kleinanzeigen.saved).toBe(true);
  expect(outcome.harvest.wggesucht.saved).toBe(true);
  expect(outcome.harvest.immoscout.saved).toBe(true);
});

test("browserClient /open allowlist allows only the 3 platforms and accounts.google.com", async () => {
  expect(isAllowedBrowserUrl("https://www.kleinanzeigen.de/m-einloggen.html")).toBe("https://www.kleinanzeigen.de/m-einloggen.html");
  expect(isAllowedBrowserUrl("https://www.wg-gesucht.de/")).toBe("https://www.wg-gesucht.de/");
  expect(isAllowedBrowserUrl("https://sso.immobilienscout24.de/login")).toBe("https://sso.immobilienscout24.de/login");
  expect(isAllowedBrowserUrl("https://accounts.google.com/signin")).toBe("https://accounts.google.com/signin");
  expect(isAllowedBrowserUrl("http://www.wg-gesucht.de/")).toBeNull();
  expect(isAllowedBrowserUrl("https://evil.example/wg-gesucht.de")).toBeNull();
  expect(isAllowedBrowserUrl("https://user:pass@www.wg-gesucht.de/")).toBeNull();

  const { fetcher, calls } = scriptedFetch(() => ({ json: { ok: true } }));
  const client = createBrowserClient({ controlUrl: "http://browser:7000", controlToken: "tok", fetcher });
  await expect(client.openUrl("https://evil.example")).rejects.toThrow(/allowlist/);
  expect(calls).toHaveLength(0);
  await client.openUrl("https://accounts.google.com/");
  expect(calls[0].headers["X-Control-Token"]).toBe("tok");
});

test("VNC WebSocket proxy rejects requests without a valid session cookie and proxies authenticated upgrades", async () => {
  const { store, clock } = makeDeps();
  const minted = await mintLoginLink({ store, baseUrl: BASE_URL, now: () => clock.at });
  const deps = makeDeps();
  const gateRes = await handleLogin(new Request(minted.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "password=correct-horse&code=123456",
  }), { ...deps.deps, store });
  const cookiePair = (gateRes.headers.get("Set-Cookie") ?? "").split(";")[0];

  // HTTP request without cookie -> 401
  const httpUnauth = await handleLogin(new Request(`${BASE_URL}/login/vnc`), { ...deps.deps, store });
  expect(httpUnauth.status).toBe(401);

  // Start mock upstream VNC/websockify TCP server
  let upstreamHits = 0;
  let receivedRaw = "";
  const upstreamServer = createTcpServer((sock) => {
    upstreamHits += 1;
    sock.once("data", (chunk) => {
      receivedRaw = chunk.toString("utf8");
      sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      sock.on("data", (payload) => sock.write(payload));
    });
  });
  await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstreamServer.address() as { port: number }).port;

  // Start HTTP server calling handleVncUpgrade
  const proxyServer = createHttpServer();
  proxyServer.on("upgrade", (req, socket, head) => {
    void handleVncUpgrade(req, socket, head, {
      store,
      expectedOrigin: BASE_URL,
      vncHost: "127.0.0.1",
      vncPort: upstreamPort,
      now: () => clock.at,
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxyServer.address() as { port: number }).port;

  const sendUpgrade = (extraHeaders: string) => new Promise<string>((resolve) => {
    const client: Socket = createConnection(proxyPort, "127.0.0.1", () => {
      client.write(
        `GET /login/vnc HTTP/1.1\r\nHost: 127.0.0.1\r\n${extraHeaders}`
        + "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let out = "";
    client.on("data", (d) => { out += d.toString("utf8"); });
    client.on("end", () => resolve(out));
    client.on("close", () => resolve(out));
  });

  try {
    // 1. Upgrade WITHOUT Origin or with wrong Origin (even with valid cookie) must be rejected 403
    expect(await sendUpgrade(`Cookie: ${cookiePair}\r\n`)).toContain("403 Forbidden");
    expect(await sendUpgrade(`Origin: https://evil.example\r\nCookie: ${cookiePair}\r\n`)).toContain("403 Forbidden");
    expect(await sendUpgrade(`Origin: http://inbox.example.test\r\nCookie: ${cookiePair}\r\n`)).toContain("403 Forbidden");
    expect(await sendUpgrade(`Origin: null\r\nCookie: ${cookiePair}\r\n`)).toContain("403 Forbidden");
    expect(upstreamHits).toBe(0);

    // 2. Upgrade WITH valid Origin but WITHOUT session cookie must be rejected 401 and never connect upstream
    const unauthReply = await sendUpgrade(`Origin: ${BASE_URL}\r\n`);
    expect(unauthReply).toContain("401 Unauthorized");
    expect(upstreamHits).toBe(0);

    // 3. Upgrade WITH valid Origin and valid inbox_login cookie proxies to upstream and strips Cookie header
    const proxiedData = await new Promise<string>((resolve) => {
      const client: Socket = createConnection(proxyPort, "127.0.0.1", () => {
        client.write(
          `GET /login/vnc HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${BASE_URL}\r\nCookie: ${cookiePair}\r\n`
          + "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      let buf = "";
      let sentPing = false;
      client.on("data", (d) => {
        buf += d.toString("utf8");
        if (!sentPing && buf.includes("101 Switching Protocols")) {
          sentPing = true;
          client.write("RFB-HELLO");
        } else if (buf.includes("RFB-HELLO")) {
          client.end();
          resolve(buf);
        }
      });
    });
    expect(upstreamHits).toBe(1);
    expect(receivedRaw).toContain("GET /websockify HTTP/1.1");
    expect(receivedRaw).not.toContain("inbox_login=");
    expect(proxiedData).toContain("RFB-HELLO");
  } finally {
    proxyServer.close();
    upstreamServer.close();
  }
});

test("MCP tools expose create_login_link, updated account_login, and session_status without secret parameters", async () => {
  const { accountService } = makeDeps({ useD1: true });
  const server = new McpServer({ name: "test", version: "0.1.0" });
  registerAccountTools(server, accountService, { probeAllowed: false });

  // Input schemas remain free of password/token/code parameters
  expect(accountInputs.createLoginLink.safeParse({}).success).toBe(true);
  expect(accountInputs.sessionStatus.safeParse({}).success).toBe(true);

  const link = await accountService.createLoginLink();
  expect(link.url).toMatch(/^https:\/\/inbox\.example\.test\/login\/[A-Za-z0-9_-]{43}$/);
  expect(link.expires_in_seconds).toBe(900);
  expect(link.instructions).not.toMatch(/EditThisCookie/);

  // Save a session and inspect sessionStatus()
  await saveHarvestedCookies([
    { name: "X-Access-Token", value: "wg-acc", domain: ".wg-gesucht.de" },
    { name: "X-Refresh-Token", value: "wg-ref", domain: ".wg-gesucht.de" },
    { name: "X-Dev-Ref-No", value: "wg-dev", domain: ".wg-gesucht.de" },
    { name: "X-User-Id", value: "4242", domain: "www.wg-gesucht.de" },
  ], accountService.harvestDeps());

  const status = await accountService.sessionStatus();
  expect(status.sites).toMatchObject({
    wggesucht: { valid: true, connected: true, renewal_method: "website_cookies" },
    kleinanzeigen: { valid: false, connected: false, renewal_method: null },
    immoscout: { valid: false, connected: false, renewal_method: null },
  });
});

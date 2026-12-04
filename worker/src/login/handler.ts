import { TOKEN_PATTERN } from "../setup";
import type { SiteName } from "../sites";
import { clientKey, type FailedAuthThrottle, type Limiter } from "../throttle";
import { serveLoginAsset } from "./assets";
import { isAllowedBrowserUrl, PLATFORM_LOGIN_URLS, type BrowserClient } from "./browserClient";
import { harvestBrowserCookies, type HarvestDeps } from "./cookies";
import {
  consumeLoginLink, createLoginSession, isLoginLinkValid, verifyLoginSessionCookie, type LoginStore,
} from "./links";

export const LOGIN_PREFIX = "/login";
const MAX_FORM_BYTES = 16 * 1024;
const MAX_JSON_BYTES = 8 * 1024;

export interface LoginHandlerDeps {
  store: LoginStore;
  throttle: FailedAuthThrottle;
  limiter?: Limiter;
  verifyOwner: (password: string, code: string) => Promise<boolean>;
  browser: BrowserClient;
  accountStatus: () => Promise<Record<string, unknown>>;
  harvestDeps: Omit<HarvestDeps, "browser" | "accountStatus">;
  now?: () => number;
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const GATE_STYLE = `
:root{color-scheme:light dark;--bg:#f4f4f3;--card:#fff;--field:#fafaf9;--fg:#1a1a19;--soft:#4f4f4c;--muted:#70706c;--line:rgba(26,26,25,.12);--line-strong:rgba(26,26,25,.24);--solid:#1a1a19;--solid-fg:#fff;--bad:#a3261c;--bad-bg:rgba(163,38,28,.07)}
@media (prefers-color-scheme:dark){:root{--bg:#131313;--card:#1c1c1b;--field:#161616;--fg:#ededeb;--soft:#b5b5b0;--muted:#8d8d88;--line:rgba(237,237,235,.1);--line-strong:rgba(237,237,235,.22);--solid:#ededeb;--solid-fg:#161616;--bad:#f1948a;--bad-bg:rgba(241,148,138,.09)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:flex-start;justify-content:center;padding:48px 16px;background:var(--bg);color:var(--fg);font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:26rem;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:32px}
h1{margin:0 0 8px;font-size:18px;font-weight:600}
p.lead{margin:0 0 20px;font-size:13px;color:var(--soft)}
label{display:block;margin:0 0 6px;font-weight:500;font-size:13px}
input{display:block;width:100%;padding:10px 12px;margin-bottom:14px;border:1px solid var(--line-strong);border-radius:10px;background:var(--field);color:var(--fg);font:inherit}
button{display:flex;align-items:center;justify-content:center;width:100%;min-height:44px;margin-top:8px;padding:10px 20px;border-radius:10px;border:1px solid transparent;background:var(--solid);color:var(--solid-fg);font:500 14px/1.4 inherit;cursor:pointer}
.notice{margin:0 0 16px;padding:10px 14px;border-radius:10px;border:1px solid var(--bad);background:var(--bad-bg);color:var(--bad);font-size:13px;font-weight:500}
`;

async function gateStyleHash(): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(GATE_STYLE)));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

async function gatePage(status: number, title: string, body: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${GATE_STYLE}</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${await gateStyleHash()}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      ...extraHeaders,
    },
  });
}

function gateFormHtml(error: string): string {
  const notice = error ? `<p class="notice" role="alert">${escapeHtml(error)}</p>` : "";
  return `<h1>Owner-Login</h1><p class="lead">Melde dich an, um den Remote-Browser für die Plattform-Logins zu öffnen.</p>${notice}`
    + `<form method="post">`
    + `<label for="password">Passwort</label><input id="password" name="password" type="password" autocomplete="current-password" required>`
    + `<label for="code">TOTP-Code (6 Ziffern)</label><input id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required>`
    + `<button type="submit">Anmelden</button></form>`;
}

function loginWorkspaceResponse(url: URL, statusData: Record<string, unknown>): Response {
  const sites = (statusData.sites ?? {}) as Record<string, { connected?: boolean }>;
  const labels: Array<[SiteName, string]> = [
    ["kleinanzeigen", "Kleinanzeigen"],
    ["wggesucht", "WG-Gesucht"],
    ["immoscout", "ImmoScout24"],
  ];
  const cards = labels.map(([site, title]) => {
    const connected = Boolean(sites[site]?.connected);
    return `<div class="site"><div class="site-head"><span>${escapeHtml(title)}</span>`
      + `<span id="status-${site}" class="badge ${connected ? "ok" : "no"}">${connected ? "✅ Verbunden" : "❌ Nicht verbunden"}</span></div>`
      + `<button type="button" data-open-site="${site}">Login-Seite öffnen</button>`
      + `<p id="hint-${site}" class="hint"></p></div>`;
  }).join("");

  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>Plattform-Logins – inbox-mcp</title>`
    + `<link rel="stylesheet" href="/login/assets/login.css"></head><body>`
    + `<div class="wrap"><section class="panel"><h1>Plattform-Logins</h1>`
    + `<p class="lead">Öffne die gewünschte Plattform, logge dich im Remote-Browser ein (inkl. Google-Login/2FA/Captcha) und übernimm danach die Sitzungen.</p>`
    + `<div class="sites">${cards}</div>`
    + `<button id="harvest-btn" class="primary" type="button">Fertig – Sitzungen übernehmen</button>`
    + `<p id="feedback" class="msg" role="status"></p>`
    + `</section><section class="viewer"><div class="vnc-bar"><span id="vnc-state">Verbinde…</span>`
    + `<button id="reconnect-btn" type="button">Neu verbinden</button></div>`
    + `<div id="vnc-screen"></div></section></div>`
    + `<script type="module" src="/login/assets/login.js"></script></body></html>`;

  const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ${wsProto}//${url.host}; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

function jsonReply(status: number, data: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...headers,
    },
  });
}

async function readBoundedText(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (Number.isFinite(declared) && declared > limit) return null;
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > limit) return null;
  return text;
}

function sameOriginAllowed(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return origin === url.origin;
}

function clientAddress(request: Request): string {
  const forwarded = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || null;
  return clientKey(request.headers.get("CF-Connecting-IP") ?? forwarded);
}

export async function handleLogin(request: Request, deps: LoginHandlerDeps): Promise<Response> {
  const url = new URL(request.url);
  const now = deps.now ?? Date.now;
  const path = url.pathname;

  if (path.startsWith("/login/assets/")) {
    if (request.method !== "GET") return jsonReply(405, { error: "method not allowed" });
    const asset = serveLoginAsset(path.slice("/login/assets/".length));
    return asset ?? jsonReply(404, { error: "not found" });
  }

  if (path === "/login/vnc") {
    const valid = await verifyLoginSessionCookie(deps.store, request.headers.get("Cookie"), now());
    if (!valid) return jsonReply(401, { error: "unauthorized" });
    return jsonReply(426, { error: "websocket upgrade required" }, { Upgrade: "websocket" });
  }

  if (path === "/login" || path === "/login/") {
    if (request.method !== "GET") return jsonReply(405, { error: "method not allowed" });
    const valid = await verifyLoginSessionCookie(deps.store, request.headers.get("Cookie"), now());
    if (!valid) {
      return gatePage(401, "Sitzung ungültig", "<h1>Sitzung ungültig</h1><p class=\"lead\">Bitte einen neuen Login-Link anfordern.</p>");
    }
    await deps.browser.setMode("login").catch(() => undefined);
    return loginWorkspaceResponse(url, await deps.accountStatus());
  }

  if (path === "/login/status") {
    if (request.method !== "GET") return jsonReply(405, { error: "method not allowed" });
    const valid = await verifyLoginSessionCookie(deps.store, request.headers.get("Cookie"), now());
    if (!valid) return jsonReply(401, { error: "unauthorized" });
    return jsonReply(200, await deps.accountStatus());
  }

  if (path === "/login/open") {
    if (request.method !== "POST") return jsonReply(405, { error: "method not allowed" });
    if (!sameOriginAllowed(request, url)) return jsonReply(403, { error: "invalid origin" });
    const valid = await verifyLoginSessionCookie(deps.store, request.headers.get("Cookie"), now());
    if (!valid) return jsonReply(401, { error: "unauthorized" });
    const raw = await readBoundedText(request, MAX_JSON_BYTES);
    if (raw === null) return jsonReply(413, { error: "request body too large" });
    let body: { site?: unknown; url?: unknown } = {};
    try {
      body = raw ? (JSON.parse(raw) as { site?: unknown; url?: unknown }) : {};
    } catch {
      return jsonReply(400, { error: "invalid JSON" });
    }
    let targetUrl: string | null = null;
    if (typeof body.site === "string" && body.site in PLATFORM_LOGIN_URLS) {
      targetUrl = PLATFORM_LOGIN_URLS[body.site as SiteName];
    } else if (typeof body.url === "string") {
      targetUrl = isAllowedBrowserUrl(body.url);
    }
    if (!targetUrl) return jsonReply(400, { error: "Erlaubte Plattform oder URL fehlt." });
    try {
      await deps.browser.setMode("login");
      await deps.browser.openUrl(targetUrl);
      return jsonReply(200, { ok: true, url: targetUrl });
    } catch (error) {
      return jsonReply(502, { error: error instanceof Error ? error.message : "Browser konnte URL nicht öffnen." });
    }
  }

  if (path === "/login/harvest") {
    if (request.method !== "POST") return jsonReply(405, { error: "method not allowed" });
    if (!sameOriginAllowed(request, url)) return jsonReply(403, { error: "invalid origin" });
    const valid = await verifyLoginSessionCookie(deps.store, request.headers.get("Cookie"), now());
    if (!valid) return jsonReply(401, { error: "unauthorized" });
    try {
      const outcome = await harvestBrowserCookies({
        ...deps.harvestDeps,
        browser: deps.browser,
        accountStatus: deps.accountStatus,
      });
      return jsonReply(200, outcome);
    } catch (error) {
      return jsonReply(502, { error: error instanceof Error ? error.message : "Sitzungsübernahme fehlgeschlagen." });
    }
  }

  if (path.startsWith("/login/")) {
    const token = path.slice("/login/".length);
    if (!TOKEN_PATTERN.test(token)) {
      return gatePage(404, "Link ungültig", "<h1>Link ungültig</h1><p class=\"lead\">Dieser Login-Link ist abgelaufen oder wurde bereits verwendet.</p>");
    }
    if (request.method === "GET") {
      const ok = await isLoginLinkValid(deps.store, token, now());
      if (!ok) {
        return gatePage(404, "Link ungültig", "<h1>Link ungültig</h1><p class=\"lead\">Dieser Login-Link ist abgelaufen oder wurde bereits verwendet.</p>");
      }
      return gatePage(200, "Owner-Login – inbox-mcp", gateFormHtml(""));
    }
    if (request.method === "POST") {
      const ok = await isLoginLinkValid(deps.store, token, now());
      if (!ok) {
        return gatePage(404, "Link ungültig", "<h1>Link ungültig</h1><p class=\"lead\">Dieser Login-Link ist abgelaufen oder wurde bereits verwendet.</p>");
      }
      const client = clientAddress(request);
      const wait = deps.throttle.retryAfter(client);
      if (wait > 0) {
        return gatePage(429, "Zu viele Versuche", gateFormHtml(`Zu viele Fehlversuche. Bitte ${wait} Sekunden warten.`), { "Retry-After": String(wait) });
      }
      const raw = await readBoundedText(request, MAX_FORM_BYTES);
      if (raw === null) return gatePage(413, "Anfrage zu groß", gateFormHtml("Eingabe zu groß."));
      const params = new URLSearchParams(raw);
      const password = params.get("password") ?? "";
      const code = (params.get("code") ?? "").trim();
      const verified = await deps.verifyOwner(password, code);
      if (!verified) {
        const exceeded = await deps.throttle.fail(client, deps.limiter);
        if (exceeded) {
          const retry = deps.throttle.retryAfter(client);
          return gatePage(429, "Zu viele Versuche", gateFormHtml(`Zu viele Fehlversuche. Bitte ${retry} Sekunden warten.`), { "Retry-After": String(retry) });
        }
        return gatePage(401, "Anmeldung fehlgeschlagen", gateFormHtml("Passwort oder TOTP-Code ungültig."));
      }
      const consumed = await consumeLoginLink(deps.store, token, now());
      if (!consumed) {
        return gatePage(404, "Link ungültig", "<h1>Link ungültig</h1><p class=\"lead\">Dieser Login-Link ist abgelaufen oder wurde bereits verwendet.</p>");
      }
      const session = await createLoginSession(deps.store, now());
      return new Response(null, {
        status: 303,
        headers: {
          Location: "/login",
          "Set-Cookie": session.cookie,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
        },
      });
    }
    return gatePage(405, "Methode nicht erlaubt", "<h1>Methode nicht erlaubt</h1>");
  }

  return jsonReply(404, { error: "not found" });
}

import { createMcpHandler } from "agents/mcp/server";
import { RuntimeDurableObject } from "./node/durable";

import manifest from "../package.json";
import { handleInternalAgent, INTERNAL_PREFIX } from "./agent/internalApi";
import { isAgentBackend } from "./agent/schemas";
import { AccountService, type KeepAliveResult } from "./accounts";
import { healFromBrowser } from "./browser/heal";
import { createWgAdEditor } from "./browser/wgAds";
import { watchHealth, type SyncHealthRow } from "./notify/health";
import type { SiteName } from "./sites";
import { CacheSync } from "./cache/sync";
import type { Platform } from "./cache/map";
import { createBrowseCore } from "./browser/core";
import { createBrowserFetcher } from "./browser/fetcher";
import { isBrowserLoginBusy } from "./login/browserMode";
import { LABEL_PATTERN, verify } from "./auth";
import { DOWNLOAD_PREFIX, FileVault, handleDownload } from "./files/signedLinks";
import { bodyProblem, boundedBody, MAX_BODY_BYTES, SECURITY_HEADERS } from "./guard";
import { createBrowserClient, handleLogin, LOGIN_PREFIX } from "./login";
import { tierConfig } from "./tiers";
import { accessToken, authorize, AUTHORIZE_PATH, FINISH_PREFIX, isResourcePath, MAX_OAUTH_BODY_BYTES, oauthRoute, resourceMetadataUrl, verifyAccess, type OAuthContext } from "./oauth";
import { d1TotpReplayStore, OWNER_LABEL, verifyOwnerLogin } from "./owner";
import * as immoscout from "./immoscout";
import * as kaApi from "./kaApi";
import * as kleinanzeigen from "./kleinanzeigen";
import { buildServer, type Env, type Sessions } from "./server";
import { lookupLabel, TOKEN_PATTERN } from "./setup";
import { clientKey, FailedAuthThrottle } from "./throttle";
import * as wggesucht from "./wggesucht";

const ROUTE = "/mcp";
const ACCOUNT_PREFIX = "/account/";
const OWNER_HEADER = "X-Flatsearch-Owner";
const SETUP_MAX_BODY_BYTES = 384 * 1024;
const FORWARDED_HEADERS = ["Content-Type", "Accept", "Mcp-Session-Id", "Mcp-Protocol-Version", "Mcp-Method", "Mcp-Name", "Last-Event-ID"];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const throttle = new FailedAuthThrottle();
const KEEPALIVE_MS = 30 * 60 * 1000;
const OWNER_KEY = "keepalive-owner";
export const MIN_ALARM_GAP_MS = 60 * 1000;

/** Next keepalive time: the earliest due sync, but never sooner than a minute and never later than the keepalive period. */
export function nextAlarmAt(now: number, nextSyncAt: number | null): number {
  return Math.max(now + MIN_ALARM_GAP_MS, Math.min(now + KEEPALIVE_MS, nextSyncAt ?? Number.MAX_SAFE_INTEGER));
}

const csv = (value: string | undefined): string[] => (value ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);

function reply(status: number, message: string, extra: Record<string, string> = {}): Response {
  return Response.json({ error: message }, {
    status, headers: { ...SECURITY_HEADERS, ...extra },
  });
}

const failure = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error");

export class FlatsearchSession extends RuntimeDurableObject<Env> {
  private readonly browserClient = createBrowserClient({
    controlUrl: this.env.BROWSER_CONTROL_URL, controlToken: this.env.BROWSER_CONTROL_TOKEN,
  });
  private readonly browseCore = this.env.BROWSE_CORE ?? (this.env.NODE_RUNTIME ? createBrowseCore({
    cdpUrl: this.env.BROWSER_CDP_URL || "http://browser-internal:9222",
    isBusy: async () => isBrowserLoginBusy(this.browserClient, this.env.DB),
  }) : undefined);
  private readonly browserFetcher = this.env.NODE_RUNTIME ? createBrowserFetcher({
    cdpUrl: this.env.BROWSER_CDP_URL || "http://browser-internal:9222",
    isBusy: async () => isBrowserLoginBusy(this.browserClient, this.env.DB),
  }) : undefined;
  private readonly wgAdEditor = createWgAdEditor({
    cdpUrl: this.env.BROWSER_CDP_URL || "http://browser-internal:9222",
    isBusy: async () => isBrowserLoginBusy(this.browserClient, this.env.DB),
  });
  private readonly sessions: Sessions = {
    kleinanzeigen: kleinanzeigen.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    wggesucht: wggesucht.session({ userAgent: this.env.BROWSER_USER_AGENT }),
    immoscout: immoscout.session(),
    kleinanzeigenApi: kaApi.session({}, this.env.KA_APP_VERSION),
  };

  private accounts(owner: string): AccountService {
    return new AccountService({
      storage: this.ctx.storage, label: owner, secret: this.env.ACCOUNT_ENC_KEY, baseUrl: this.env.PUBLIC_BASE_URL,
      kaVersion: this.env.KA_APP_VERSION, db: this.env.DB,
      telegram: { TELEGRAM_BOT_TOKEN: this.env.TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID: this.env.TELEGRAM_CHAT_ID },
      browserFetcher: this.browserFetcher,
      tiers: tierConfig(this.env as unknown as Record<string, string | undefined>),
      agentBackend: this.env.AGENT_BACKEND && isAgentBackend(this.env.AGENT_BACKEND) ? this.env.AGENT_BACKEND : "codex",
      browseCore: this.browseCore,
      wgAdEditor: this.env.NODE_RUNTIME ? this.wgAdEditor : undefined,
      healFromBrowser: this.env.NODE_RUNTIME ? (sites) => {
        const service = this.accounts(owner);
        return healFromBrowser(sites, {
          cdpUrl: this.env.BROWSER_CDP_URL || "http://browser-internal:9222",
          isBusy: async () => isBrowserLoginBusy(this.browserClient, this.env.DB),
          save: service.harvestDeps(),
          log: (line) => console.warn(line),
        });
      } : undefined,
      fileVault: this.env.NODE_RUNTIME ? new FileVault({
        db: this.env.DB, secret: this.env.ACCOUNT_ENC_KEY,
        baseUrl: this.env.PUBLIC_BASE_URL || "http://localhost",
      }) : undefined,
      index: {
        get: (key) => this.env.CACHE.get(key),
        put: (key, value, options) => this.env.CACHE.put(key, value, options),
        delete: (key) => this.env.CACHE.delete(key),
      },
    });
  }

  async runScheduledSync(platform: Platform): Promise<Record<string, unknown>> {
    return new CacheSync(this.env.DB, this.accounts(OWNER_LABEL)).run(platform);
  }

  private async armKeepAlive(owner: string): Promise<void> {
    if ((await this.ctx.storage.get(OWNER_KEY)) !== owner) await this.ctx.storage.put(OWNER_KEY, owner);
    const stored = await this.ctx.storage.list({ prefix: "vault:", limit: 1 });
    if (stored.size && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  private async watchHealth(results: Partial<Record<SiteName, KeepAliveResult>>): Promise<void> {
    const rows = this.env.SYNC_ENABLED === "false" ? [] : ((await this.env.DB.prepare("SELECT platform,last_ok_at,last_error,backoff_until FROM sync_state").all<SyncHealthRow>()).results ?? []);
    const outcome = await watchHealth({
      results,
      syncRows: rows,
      storage: this.ctx.storage,
      env: { TELEGRAM_BOT_TOKEN: this.env.TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID: this.env.TELEGRAM_CHAT_ID },
      resetSync: async (site) => {
        await this.env.DB.prepare("UPDATE sync_state SET backoff_until=NULL,backoff_ms=NULL,next_run_at=? WHERE platform=?").bind(Date.now(), site).run();
      },
    });
    if (outcome.alerted.length || outcome.recovered.length || outcome.syncReset.length) {
      console.log(`health alerted=${outcome.alerted.join(",") || "-"} recovered=${outcome.recovered.join(",") || "-"} sync_reset=${outcome.syncReset.join(",") || "-"}`);
    }
  }

  override async alarm(): Promise<void> {
    const owner = await this.ctx.storage.get<string>(OWNER_KEY);
    if (!owner || !LABEL_PATTERN.test(owner)) return;
    const accounts = this.accounts(owner);
    if (this.env.SYNC_ENABLED !== "false") {
      const syncResults = await new CacheSync(this.env.DB, accounts).run();
      console.log(`cache sync key=${owner} ${Object.entries(syncResults).map(([site, result]) => `${site}=${(result as any).synced ? "ok" : "skipped"}`).join(" ")}`);
    }
    const results = await accounts.keepAlive();
    console.log(`keepalive key=${owner} ${Object.entries(results).map(([site, result]) => `${site}=${result}`).join(" ") || "no sessions"}`);
    await this.watchHealth(results).catch((error) => console.warn(`health watch error=${error instanceof Error ? error.message : "unknown"}`));
    if (Object.values(results).some((result) => result !== "ended")) {
      if (this.env.SYNC_ENABLED === "false") {
        await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
      } else {
        const state = await this.env.DB.prepare("SELECT MIN(next_run_at) AS at FROM sync_state WHERE next_run_at IS NOT NULL").first<{ at: number | null }>();
        await this.ctx.storage.setAlarm(nextAlarmAt(Date.now(), state?.at ?? null));
      }
    }
  }

  async onboarding(owner: string, onward: string, formTarget: string): Promise<string> {
    if (!LABEL_PATTERN.test(owner)) return onward;
    return this.accounts(owner).onboarding(onward, formTarget);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      const owner = request.headers.get(OWNER_HEADER) ?? "";
      if (!LABEL_PATTERN.test(owner)) return reply(500, "internal error");
      const path = new URL(request.url).pathname;
      if (path.startsWith(ACCOUNT_PREFIX)) {
        const page = await this.accounts(owner).setupPage(request, path.slice(ACCOUNT_PREFIX.length));
        await this.armKeepAlive(owner);
        return page;
      }
      if (path === LOGIN_PREFIX || path.startsWith(`${LOGIN_PREFIX}/`)) {
        const accountService = this.accounts(owner);
        const page = await handleLogin(request, {
          store: accountService.loginStore(),
          throttle,
          limiter: this.env.AUTH_FAILURES,
          verifyOwner: (password, code) => verifyOwnerLogin(this.env, password, code, Date.now(), d1TotpReplayStore(this.env.DB)),
          browser: createBrowserClient({
            controlUrl: this.env.BROWSER_CONTROL_URL,
            controlToken: this.env.BROWSER_CONTROL_TOKEN,
          }),
          accountStatus: () => accountService.status(),
          harvestDeps: {
            ...accountService.harvestDeps(),
            cdpUrl: this.env.BROWSER_CDP_URL,
          },
        });
        if (path === "/login/harvest" && page.ok) await this.armKeepAlive(owner);
        return page;
      }
      this.ctx.waitUntil(this.armKeepAlive(owner).catch(() => undefined));
      const handler = createMcpHandler(() => buildServer(this.env, owner, manifest.version, this.sessions, this.accounts(owner)), {
        route: ROUTE, corsOptions: false, allowedOriginHostnames: "*",
        onerror: (error) => console.error(`mcp error: ${failure(error)}`),
      });
      return await handler(request, this.env, this.ctx as unknown as ExecutionContext);
    } catch (error) {
      console.error(`session failed: ${failure(error)}`);
      return reply(500, "internal error");
    }
  }
}

async function setupRoute(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return reply(405, "method not allowed", { Allow: "GET, POST" });
  const token = url.pathname.slice(ACCOUNT_PREFIX.length);
  const label = TOKEN_PATTERN.test(token) ? await lookupLabel({
    get: (key) => env.CACHE.get(key), put: async () => undefined, delete: async () => undefined,
  }, token) : null;
  if (label === null || !LABEL_PATTERN.test(label)) return reply(404, "not found");
  const headers = new Headers({ [OWNER_HEADER]: label });
  const type = request.headers.get("Content-Type");
  if (type) headers.set("Content-Type", type);
  const origin = request.headers.get("Origin");
  if (origin) headers.set("Origin", origin);
  const body = request.method === "POST" ? await boundedBody(request, SETUP_MAX_BODY_BYTES) : undefined;
  if (body === null) return reply(413, "request body too large");
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  return session.fetch(new Request(request.url, { method: request.method, headers, body, redirect: "manual" }));
}

export async function handle(request: Request, env: Env, guard: FailedAuthThrottle = throttle): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === INTERNAL_PREFIX || url.pathname.startsWith(`${INTERNAL_PREFIX}/`)) {
    return handleInternalAgent(request, url, env);
  }
  const allowedHosts = csv(env.ALLOWED_HOSTS);
  if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return reply(421, "invalid host");
  if (url.protocol !== "https:" && !LOCAL_HOSTS.includes(url.hostname)) return reply(400, "https required");
  if (url.pathname.startsWith(ACCOUNT_PREFIX)) return setupRoute(request, env, url);
  if (url.pathname.startsWith(DOWNLOAD_PREFIX)) {
    return handleDownload(request, url, new FileVault({ db: env.DB, secret: env.ACCOUNT_ENC_KEY, baseUrl: env.PUBLIC_BASE_URL || url.origin }));
  }
  if (url.pathname === LOGIN_PREFIX || url.pathname.startsWith(`${LOGIN_PREFIX}/`)) {
    const headers = new Headers(request.headers);
    headers.set(OWNER_HEADER, OWNER_LABEL);
    const body = request.method === "POST" ? await boundedBody(request, SETUP_MAX_BODY_BYTES) : undefined;
    if (body === null) return reply(413, "request body too large");
    const session = env.SESSIONS.get(env.SESSIONS.idFromName(OWNER_LABEL));
    return session.fetch(new Request(request.url, { method: request.method, headers, body, redirect: "manual" }));
  }
  const client = clientKey(request.headers.get("CF-Connecting-IP"));
  const oauth: OAuthContext = {
    env, origin: url.origin, client, guard, now: Date.now,
    readBody: async (incoming) => {
      const bytes = await boundedBody(incoming, MAX_OAUTH_BODY_BYTES);
      return bytes === null ? null : new TextDecoder().decode(bytes);
    },
  };
  if (url.pathname === AUTHORIZE_PATH || url.pathname.startsWith(FINISH_PREFIX)) return authorize(request, url, oauth);
  const origin = request.headers.get("Origin");
  if (origin !== null && !csv(env.ALLOWED_ORIGINS).includes(origin.toLowerCase())) return reply(403, "invalid origin");
  const answered = await oauthRoute(request, url, oauth);
  if (answered) return answered;
  if (!isResourcePath(url.pathname)) return reply(404, "not found");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return reply(413, "request body too large");
  const wait = guard.retryAfter(client);
  if (wait) return reply(429, "too many failed attempts", { "Retry-After": String(wait) });
  const authorization = request.headers.get("Authorization");
  const label = await verify(env.DB, authorization) ?? await verifyAccess(env, authorization);
  if (label === null) {
    if (await guard.fail(client, env.AUTH_FAILURES)) console.warn(`blocked ${client} after repeated failed authentication`);
    const challenge = `Bearer realm="inbox-mcp"${accessToken(authorization) ? ', error="invalid_token"' : ""}, resource_metadata="${resourceMetadataUrl(url.origin, url.pathname)}"`;
    return reply(401, "unauthorized", { "WWW-Authenticate": challenge });
  }
  if (request.method !== "POST") return reply(405, "method not allowed", { Allow: "POST" });
  const body = await boundedBody(request);
  if (body === null) return reply(413, "request body too large");
  const problem = bodyProblem(body);
  if (problem) return reply(400, problem);
  console.log(`key=${label} ${request.method} ${ROUTE}`);
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (env.NODE_RUNTIME) headers.set("Host", url.host);
  headers.set(OWNER_HEADER, label);
  const session = env.SESSIONS.get(env.SESSIONS.idFromName(label));
  const response = await session.fetch(new Request(`${url.origin}${ROUTE}`, { method: "POST", headers, body }));
  const answer = new Headers(response.headers);
  for (const name of [...answer.keys()]) if (name.toLowerCase().startsWith("access-control-")) answer.delete(name);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) answer.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: answer });
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error(`request failed: ${failure(error)}`);
      return reply(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;

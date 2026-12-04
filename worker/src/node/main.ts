import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import worker, { FlatsearchSession } from "../index";
import { NodeD1Database, applyMigrations } from "./d1";
import { NodeDurableObjectNamespace } from "./durable";
import { openDatabase } from "./db";
import { NodeKVNamespace } from "./kv";
import { SQLiteRateLimiter } from "./ratelimit";
import { createBrowseCore } from "../browser/core";
import { d1LoginStore } from "../login/links";
import { handleVncUpgrade } from "../login/vncProxy";
import { syncPageUserAgent } from "../login/userAgent";
import { startCacheSyncScheduler } from "./cacheScheduler";
import { createBrowserClient } from "../login/browserClient";
import { hasActiveLoginSession, isBrowserLoginBusy, reconcileBrowserMode } from "../login/browserMode";

const publicBase = process.env.PUBLIC_BASE_URL;
if (!publicBase) throw new Error("PUBLIC_BASE_URL is required");
const baseUrl = new URL(publicBase);
if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("PUBLIC_BASE_URL must use http or https");
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 8787);
const db: DatabaseSync = openDatabase();
applyMigrations(db);
const env = {
  ...process.env,
  DB: new NodeD1Database(db),
  CACHE: new NodeKVNamespace(db),
  SESSIONS: undefined as unknown,
  AUTH_FAILURES: new SQLiteRateLimiter(db),
  PUBLIC_BASE_URL: baseUrl.origin,
  NODE_RUNTIME: true,
} as any;
const browserClient = createBrowserClient({ controlUrl: env.BROWSER_CONTROL_URL, controlToken: env.BROWSER_CONTROL_TOKEN });
env.BROWSE_CORE = createBrowseCore({
  cdpUrl: env.BROWSER_CDP_URL || "http://browser-internal:9222",
  isBusy: () => isBrowserLoginBusy(browserClient, env.DB),
});
await browserClient
  .setMode("service").catch((error) => console.warn(`browser service mode unavailable: ${error instanceof Error ? error.name : "unknown"}`));
// Use the login browser's exact User-Agent for all cookie-bearing platform requests (retry while Chrome starts).
void (async () => {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (await syncPageUserAgent(env.BROWSER_CDP_URL || "http://browser-internal:9222")) { console.log("page user agent synced from login browser"); return; }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  console.warn("could not read the login browser user agent; cookie requests use the built-in default");
})();
const browserModeTimer = setInterval(() => {
  void reconcileBrowserMode(browserClient, (now) => hasActiveLoginSession(env.DB, now))
    .catch((error) => console.warn(`browser mode reconciliation failed: ${error instanceof Error ? error.name : "unknown"}`));
}, 5 * 60 * 1000);
browserModeTimer.unref();
const sessions = new NodeDurableObjectNamespace(db, env, FlatsearchSession);
env.SESSIONS = sessions;

const cacheScheduler = startCacheSyncScheduler(
  db,
  (platform) => sessions.get(sessions.idFromName("owner")).runScheduledSync(platform),
  { enabled: process.env.SYNC_ENABLED !== "false" },
);

function ipv4Number(address: string): number | null {
  if (isIP(address) !== 4) return null;
  return address.split(".").reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0);
}
function trusted(address: string, rules: string[]): boolean {
  const normalized = address.replace(/^::ffff:/, "");
  if (normalized === "::1") return rules.includes("::1") || rules.includes("loopback");
  if (normalized.includes(":")) return rules.some((rule) => rule.toLowerCase() === normalized.toLowerCase());
  const ip = ipv4Number(normalized);
  if (ip === null) return false;
  return rules.some((rule) => {
    if (rule === "loopback") return (ip >>> 24) === 127;
    const [range, bitsText] = rule.split("/");
    const network = ipv4Number(range);
    if (network === null) return false;
    const bits = bitsText === undefined ? 32 : Number(bitsText);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (network & mask);
  });
}
const trustedProxies: string[] = (process.env.TRUSTED_PROXIES || "127.0.0.1,::1,172.16.0.0/12").split(",").map((part: string) => part.trim()).filter(Boolean);

function requestHeaders(incoming: IncomingMessage, peer: string): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  let client = peer;
  if (trusted(peer, trustedProxies)) {
    const chain = (headers.get("x-forwarded-for") ?? "").split(",").map((part) => part.trim()).filter((part) => isIP(part));
    for (let index = chain.length - 1; index >= 0; index--) {
      if (!trusted(chain[index], trustedProxies)) { client = chain[index]; break; }
    }
  }
  headers.set("CF-Connecting-IP", client);
  headers.set("X-Internal-Peer-IP", peer);
  return headers;
}

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const url = new URL(request.url || "/", baseUrl);
    if (url.pathname === "/healthz") {
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      response.end("ok\n");
      return;
    }
    const peer = request.socket.remoteAddress?.replace(/^::ffff:/, "") || "unknown";
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : Readable.toWeb(request as any) as unknown as ReadableStream<Uint8Array>;
    const webRequest = new Request(url, { method: request.method, headers: requestHeaders(request, peer), body, ...(body ? { duplex: "half" } : {}) } as RequestInit);
    const result = await (worker as any).fetch(webRequest, env) as Response;
    const headers: Record<string, string | string[]> = {};
    result.headers.forEach((value, name) => { headers[name] = value; });
    const cookies = result.headers.getSetCookie?.() ?? [];
    if (cookies.length) headers["set-cookie"] = cookies;
    response.writeHead(result.status, result.statusText, headers);
    if (!result.body || request.method === "HEAD") { response.end(); return; }
    Readable.fromWeb(result.body as any).on("error", (error) => response.destroy(error)).pipe(response);
  } catch (error) {
    console.error("request failed:", error instanceof Error ? error.message : "unknown error");
    if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("internal error\n");
  }
}

const server = createServer((request, response) => { void respond(request, response); });
// noVNC WebSocket: only /login/vnc, only with a valid login session cookie and the public origin.
server.on("upgrade", (request, socket, head) => {
  void handleVncUpgrade(request, socket, head, {
    store: d1LoginStore(env.DB),
    expectedOrigin: baseUrl.origin,
    vncHost: process.env.BROWSER_VNC_HOST || undefined,
    vncPort: process.env.BROWSER_VNC_PORT ? Number(process.env.BROWSER_VNC_PORT) : undefined,
  }).then((handled) => { if (!handled) socket.destroy(); }).catch(() => socket.destroy());
});
server.listen(port, host, () => console.log(`inbox-mcp listening on http://${host}:${port}`));

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  cacheScheduler.stop();
  console.log(`received ${signal}; shutting down`);
  server.close(() => {
    clearInterval(browserModeTimer);
    sessions.close();
    env.CACHE.close();
    db.close();
    process.exitCode = 0;
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

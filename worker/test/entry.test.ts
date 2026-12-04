import { createHash, randomBytes } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";

import { fakeD1 } from "./helpers/d1";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("agents/mcp/server", () => ({ createMcpHandler: () => async () => new Response("{}") }));

const { handle } = await import("../src/index");
const { FailedAuthThrottle, FAILURES_PER_WINDOW } = await import("../src/throttle");

const HOST = "flats.example";
const newKey = () => `fsk_${randomBytes(32).toString("base64url")}`;

function setup() {
  const store = fakeD1();
  const key = newKey();
  const revoked = newKey();
  const add = (label: string, value: string, revokedAt: string | null) => {
    const salt = randomBytes(16).toString("hex");
    const sha256 = createHash("sha256").update(Buffer.from(salt, "hex")).update(value).digest("hex");
    store.raw.prepare("INSERT INTO api_keys (label, salt, sha256, created, revoked) VALUES (?, ?, ?, ?, ?)")
      .run(label, salt, sha256, "2026-01-01T00:00:00Z", revokedAt);
  };
  add("friend", key, null);
  add("gone", revoked, "2026-02-01T00:00:00Z");
  const forwarded: Request[] = [];
  const names: string[] = [];
  const env = {
    DB: store.db, ALLOWED_HOSTS: HOST,
    SESSIONS: {
      idFromName: (name: string) => (names.push(name), name),
      get: () => ({ fetch: async (request: Request) => (forwarded.push(request), Response.json({ ok: true }, { headers: { "Access-Control-Allow-Origin": "*" } })) }),
    },
  } as any;
  return { env, key, revoked, forwarded, names, store, throttle: new FailedAuthThrottle() };
}

const call = (headers: Record<string, string> = {}, init: RequestInit & { path?: string; host?: string } = {}) =>
  new Request(`https://${init.host ?? HOST}${init.path ?? "/mcp"}`, {
    method: "POST", body: init.method === "GET" ? undefined : '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.7", ...headers }, ...init,
  });

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
  }
});

test("missing, malformed, wrong and revoked keys all get 401 and never reach the session", async () => {
  const s = setup();
  const headers: Record<string, string>[] = [
    {}, { Authorization: "" }, { Authorization: "Bearer" }, { Authorization: "Bearer " }, { Authorization: s.key },
    { Authorization: `Basic ${s.key}` }, { Authorization: `Bearer ${newKey()}` }, { Authorization: `Bearer ${s.key}x` },
    { Authorization: `Bearer ${s.key} junk` }, { Authorization: `Bearer ${s.key}, Bearer ${s.key}` },
    { Authorization: `Bearer ${s.key.slice(0, -1)}` }, { Authorization: `Bearer ${s.key.toUpperCase()}` },
    { Authorization: `Bearer ${s.revoked}` }, { Authorization: "Bearer fsk_' OR 1=1 --" }, { Authorization: `Bearer x${s.key}` },
    { "X-Flatsearch-Owner": "friend" }, { Cookie: `key=${s.key}` },
  ];
  for (const header of headers) {
    const response = await handle(call(header), s.env, new FailedAuthThrottle());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(response.headers.get("WWW-Authenticate")).toBe(`Bearer realm="inbox-mcp", resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp"`);
  }
  expect(s.forwarded).toHaveLength(0);
});

test("malformed keys are rejected without a database query", async () => {
  const s = setup();
  await handle(call({ Authorization: "Bearer fsk_short" }), s.env, s.throttle);
  await handle(call(), s.env, s.throttle);
  expect(s.store.counter.queries).toBe(0);
});

test("a valid key reaches its own session with a clean header set", async () => {
  const s = setup();
  const response = await handle(call({
    Authorization: `Bearer ${s.key}`, Cookie: "a=b", "X-Flatsearch-Owner": "admin", "X-Forwarded-For": "1.1.1.1",
    "Mcp-Protocol-Version": "2025-06-18",
  }), s.env, s.throttle);
  expect(response.status).toBe(200);
  expect(s.names).toEqual(["friend"]);
  const seen = Object.fromEntries(s.forwarded[0].headers);
  expect(seen["x-flatsearch-owner"]).toBe("friend");
  expect(seen["mcp-protocol-version"]).toBe("2025-06-18");
  expect(Object.keys(seen).sort()).toEqual(["content-type", "mcp-protocol-version", "x-flatsearch-owner"]);
  expect(JSON.stringify([...s.forwarded[0].headers])).not.toContain(s.key);
});

test("every answer carries the security headers and no CORS grant survives", async () => {
  const s = setup();
  for (const response of [await handle(call(), s.env, s.throttle), await handle(call({ Authorization: `Bearer ${s.key}` }), s.env, s.throttle)]) {
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Strict-Transport-Security")).toContain("max-age=");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  }
});

test("repeated failures from one address are throttled, even for a valid key, and other addresses are not", async () => {
  const s = setup();
  for (let n = 0; n < FAILURES_PER_WINDOW; n++) {
    expect((await handle(call({ Authorization: `Bearer ${newKey()}` }), s.env, s.throttle)).status).toBe(401);
  }
  const queries = s.store.counter.queries;
  const blocked = await handle(call({ Authorization: `Bearer ${newKey()}` }), s.env, s.throttle);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect((await handle(call({ Authorization: `Bearer ${s.key}` }), s.env, s.throttle)).status).toBe(429);
  expect(s.store.counter.queries).toBe(queries);
  expect((await handle(call({ Authorization: `Bearer ${s.key}`, "CF-Connecting-IP": "198.51.100.1" }), s.env, s.throttle)).status).toBe(200);
  expect(logged.filter((line) => line.includes("blocked"))).toHaveLength(1);
});

test("successful requests never count towards the throttle", async () => {
  const s = setup();
  for (let n = 0; n < FAILURES_PER_WINDOW * 3; n++) {
    expect((await handle(call({ Authorization: `Bearer ${s.key}` }), s.env, s.throttle)).status).toBe(200);
  }
});

test("the shared rate limiter is consulted for failures only", async () => {
  const s = setup();
  const keys: string[] = [];
  s.env.AUTH_FAILURES = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) };
  await handle(call({ Authorization: `Bearer ${s.key}` }), s.env, s.throttle);
  expect(keys).toEqual([]);
  await handle(call(), s.env, s.throttle);
  expect(keys).toEqual(["203.0.113.7"]);
});

test("other hosts, origins, paths and methods are refused", async () => {
  const s = setup();
  const auth = { Authorization: `Bearer ${s.key}` };
  expect((await handle(call(auth, { host: "flatsearch.example.workers.dev" }), s.env, s.throttle)).status).toBe(421);
  expect((await handle(call({ ...auth, Origin: "https://evil.example" }), s.env, s.throttle)).status).toBe(403);
  expect((await handle(call({ ...auth, Origin: "null" }), s.env, s.throttle)).status).toBe(403);
  for (const path of ["/", "/mcp/", "/mcp/x", "/MCP", "/.env", "/mcp%2f", "//mcp"]) {
    expect((await handle(call(auth, { path }), s.env, s.throttle)).status).toBe(404);
  }
  for (const method of ["GET", "DELETE", "PUT", "OPTIONS"]) {
    const response = await handle(call(auth, { method, body: undefined }), s.env, s.throttle);
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  }
  expect((await handle(call({}, { method: "GET", body: undefined }), s.env, s.throttle)).status).toBe(401);
  expect(s.forwarded).toHaveLength(0);
});

test("oversized, deeply nested and oversized-batch bodies are refused before the session", async () => {
  const s = setup();
  const auth = { Authorization: `Bearer ${s.key}` };
  expect((await handle(call(auth, { body: "x".repeat(300 * 1024) }), s.env, s.throttle)).status).toBe(413);
  expect((await handle(call({ ...auth, "Content-Length": "999999999" }), s.env, s.throttle)).status).toBe(413);
  expect((await handle(call(auth, { body: "[".repeat(5000) }), s.env, s.throttle)).status).toBe(400);
  expect((await handle(call(auth, { body: JSON.stringify(Array(50).fill({ jsonrpc: "2.0", id: 1, method: "ping" })) }), s.env, s.throttle)).status).toBe(400);
  expect(s.forwarded).toHaveLength(0);
});

test("logs carry the key label but never the key, the header or a stack", async () => {
  const s = setup();
  const wrong = newKey();
  await handle(call({ Authorization: `Bearer ${s.key}` }), s.env, s.throttle);
  await handle(call({ Authorization: `Bearer ${wrong}` }), s.env, s.throttle);
  s.env.SESSIONS.get = () => ({ fetch: async () => { throw new Error(`boom ${"at secret.ts:1"}`); } });
  const failed = await handle(call({ Authorization: `Bearer ${s.key}` }), s.env, s.throttle).catch(() => null);
  const text = logged.join("\n");
  expect(text).toContain("key=friend");
  expect(text).not.toContain(s.key);
  expect(text).not.toContain(wrong);
  expect(text).not.toMatch(/bearer/i);
  expect(failed).toBeNull();
});

test("plain http is refused before the key is looked at", async () => {
  const s = setup();
  const request = new Request(`http://${HOST}/mcp`, { method: "POST", body: "{}", headers: { Authorization: `Bearer ${s.key}` } });
  const response = await handle(request, s.env, s.throttle);
  expect(response.status).toBe(400);
  expect(s.store.counter.queries).toBe(0);
  expect(s.forwarded).toHaveLength(0);
});

test("setup pages reach the session without following its redirects, so the browser moves to the next onboarding link", async () => {
  const s = setup();
  const token = randomBytes(32).toString("base64url");
  s.env.CACHE = { get: async () => "friend" };
  await handle(call({}, { path: `/account/${token}`, method: "GET" }), s.env, s.throttle);
  expect(s.forwarded).toHaveLength(1);
  expect(s.forwarded[0].redirect).toBe("manual");
});

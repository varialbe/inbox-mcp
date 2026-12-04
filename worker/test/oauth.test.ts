import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { AccountService } from "../src/accounts";
import { unseal } from "../src/vault";
import { fakeD1 } from "./helpers/d1";
import { memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("agents/mcp/server", () => ({ createMcpHandler: () => async () => new Response("{}") }));

const { handle } = await import("../src/index");
const { ACCESS_SECONDS, CODE_SECONDS, FINISH_SECONDS, REFRESH_GRACE_SECONDS, REFRESH_SECONDS, verifyAccess } = await import("../src/oauth");
const { FailedAuthThrottle } = await import("../src/throttle");

const HOST = "flats.example";
const BASE = `https://${HOST}`;
const REDIRECT = "http://localhost:53124/callback";
const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const newInvite = () => `fsi_${randomBytes(15).toString("base64url")}`;
const newKey = () => `fsk_${randomBytes(32).toString("base64url")}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);
const SECRET = "k".repeat(40);
const cookie = (name: string, value: string, domain: string) => ({ name, value, domain, path: "/" });
const WG_COOKIES = [
  cookie("X-Access-Token", "acc", ".wg-gesucht.de"), cookie("X-Refresh-Token", "ref", ".wg-gesucht.de"),
  cookie("X-Dev-Ref-No", "dev", ".wg-gesucht.de"), cookie("X-User-Id", "4242", "www.wg-gesucht.de"),
];

interface InviteOptions { maxUses?: number | null; expires?: number | null; revoked?: number | null; label?: string | null }

function setup(path?: string, secret: string | undefined = undefined) {
  const store = fakeD1(path);
  const forwarded: Request[] = [];
  const names: string[] = [];
  const index = memoryIndex();
  const storages = new Map<string, ReturnType<typeof memoryStorage>>();
  const storageOf = (label: string) => storages.get(label) ?? (storages.set(label, memoryStorage()), storages.get(label) as ReturnType<typeof memoryStorage>);
  const service = (label: string) => new AccountService({
    storage: storageOf(label), index, label, secret, baseUrl: BASE, fetcher: scriptedFetch(() => ({ status: 500 })).fetcher,
  });
  const env = {
    DB: store.db, ALLOWED_HOSTS: HOST, DIAGNOSTIC_KEYS: "alwin", CACHE: { get: (key: string) => index.get(key) },
    SESSIONS: {
      idFromName: (name: string) => name,
      get: (label: string) => ({
        onboarding: (owner: string, onward: string, formTarget: string) => service(owner).onboarding(onward, formTarget),
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          if (path.startsWith("/account/")) return service(label).setupPage(request, path.slice("/account/".length));
          names.push(label);
          forwarded.push(request);
          return Response.json({ ok: true });
        },
      }),
    },
  } as any;
  const throttle = new FailedAuthThrottle();
  const addKey = (label: string, revokedAt: string | null = null) => {
    const key = newKey();
    const salt = randomBytes(16).toString("hex");
    const hash = createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex");
    store.raw.prepare("INSERT INTO api_keys (label, salt, sha256, created, revoked) VALUES (?, ?, ?, ?, ?)").run(label, salt, hash, "2026-01-01T00:00:00Z", revokedAt);
    return key;
  };
  const addInvite = (options: InviteOptions = {}) => {
    const code = newInvite();
    store.raw.prepare("INSERT INTO invites (sha256, label, max_uses, created, expires, revoked) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha(code), options.label ?? null, options.maxUses === undefined ? 1 : options.maxUses, nowSeconds(), options.expires ?? null, options.revoked ?? null);
    return code;
  };
  const send = (path: string, init: RequestInit = {}, ip = "203.0.113.7") => handle(new Request(`${BASE}${path}`, {
    ...init, headers: { "CF-Connecting-IP": ip, ...(init.headers as Record<string, string> | undefined) },
  }), env, throttle);
  const register = async (redirectUris: string[] = [REDIRECT], name = "Claude Code") => {
    const response = await send("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: redirectUris, client_name: name, token_endpoint_auth_method: "none" }) });
    return { response, body: await response.clone().json() as any };
  };
  const pkce = () => {
    const verifier = randomBytes(40).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };
  const query = (clientId: string, challenge: string, extra: Record<string, string> = {}) => new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "st-1", code_challenge: challenge, code_challenge_method: "S256",
    resource: `${BASE}/mcp`, ...extra,
  });
  const submit = (fields: URLSearchParams, name: string, invite: string, headers: Record<string, string> = {}, ip?: string) => {
    const body = new URLSearchParams(fields);
    body.delete("resource");
    body.set("name", name);
    body.set("invite_code", invite);
    return send("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", ...headers }, body: body.toString() }, ip);
  };
  const tokenCall = (fields: Record<string, string>) => send("/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
  const upload = (path: string, items: unknown) => {
    const body = new FormData();
    body.set("cookies_file", new File([JSON.stringify(items)], "cookies.json", { type: "application/json" }));
    return send(path, { method: "POST", headers: { Origin: "null" }, body });
  };
  const skip = (path: string) => {
    const body = new FormData();
    body.set("cookies_file", new File([], ""));
    body.set("skip", "1");
    return send(path, { method: "POST", headers: { Origin: "null" }, body });
  };
  const follow = async (answer: Response, each: (path: string) => Promise<Response> = skip): Promise<Response> => {
    let current = answer;
    for (let hops = 0; hops < 6; hops++) {
      const location = current.headers.get("Location");
      if (current.status !== 303 || !location?.startsWith("/")) return current;
      current = location.startsWith("/account/") ? await each(location) : await send(location);
    }
    return current;
  };
  const signIn = async (name: string, invite: string) => {
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const answer = await follow(await submit(query(client.client_id, challenge), name, invite));
    const location = answer.headers.get("Location");
    if (answer.status !== 303 || !location) return { answer, client, verifier, tokens: null as any };
    const code = new URL(location).searchParams.get("code") as string;
    const exchanged = await tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: `${BASE}/mcp` });
    return { answer, client, verifier, code, tokens: await exchanged.json() as any };
  };
  const mcp = (bearer?: string, ip?: string) => send("/mcp", {
    method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
  }, ip);
  const labels = () => store.raw.prepare("SELECT label FROM api_keys ORDER BY id").all().map((row: any) => row.label);
  const uses = (code: string) => (store.raw.prepare("SELECT uses FROM invites WHERE sha256 = ?").get(sha(code)) as any).uses;
  return { store, env, throttle, forwarded, names, storageOf, addKey, addInvite, send, register, pkce, query, submit, upload, skip, follow, tokenCall, signIn, mcp, labels, uses };
}

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void logged.push(parts.join(" ")));
  }
});
afterEach(() => {
  vi.useRealTimers();
});

const { hashOwnerPassword, totpAt } = await import("../src/owner");
const ownerSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const ownerPassword = "a long test-only owner password";
const ownerEnv = (s: ReturnType<typeof setup>) => {
  s.env.OWNER_PASSWORD_HASH = hashOwnerPassword(ownerPassword);
  s.env.OWNER_TOTP_SECRET = ownerSecret;
};
const currentTotp = () => totpAt(ownerSecret, Math.floor(Date.now() / 30_000))!;

async function ownerAuthorize(s: ReturnType<typeof setup>, clientId: string, redirectUri = REDIRECT, resource = `${BASE}/mcp`, password = ownerPassword, totp = currentTotp()) {
  const { challenge, verifier } = s.pkce();
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource, state: "owner-test" });
  const form = new URLSearchParams(query);
  form.set("password", password);
  form.set("totp", totp);
  const response = await s.send(`/authorize?${query}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" }, body: form.toString() });
  return { response, challenge, verifier };
}

test("metadata advertises CIMD and RFC 9207; resource metadata is exact", async () => {
  const s = setup();
  const metadata = await (await s.send("/.well-known/oauth-authorization-server")).json() as any;
  expect(metadata).toMatchObject({ authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  const denied = await s.mcp();
  expect(denied.status).toBe(401);
  expect((await (await s.send("/.well-known/oauth-protected-resource/mcp")).json() as any).resource).toBe(`${BASE}/mcp`);
  expect((await s.send("/.well-known/oauth-protected-resource/mcp/i/nope")).status).toBe(404);
  const { body: client } = await s.register([REDIRECT]);
  const invalid = await s.send(`/authorize?${s.query(client.client_id, s.pkce().challenge, { response_type: "token" })}`);
  expect(invalid.status).toBe(400);
  expect(invalid.headers.get("Location")).toBeNull();
  expect(await invalid.text()).toContain("This sign-in request is not valid");
});

test("DCR accepts only allowlisted redirects", async () => {
  const s = setup();
  const { response, body } = await s.register([REDIRECT]);
  expect(response.status).toBe(201);
  expect(body.token_endpoint_auth_method).toBe("none");
  expect(body.client_secret).toBeUndefined();
  for (const uri of ["https://evil.example/callback", "http://evil.example/callback", "javascript:alert(1)"]) {
    expect((await s.register([uri])).response.status).toBe(400);
  }
});

test("registration rate limiting is scoped to the requesting address", async () => {
  const s = setup();
  const keys: string[] = [];
  s.env.AUTH_FAILURES = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: keys.length < 2 }) };
  expect((await s.register()).response.status).toBe(201);
  expect((await s.register()).response.status).toBe(429);
  expect(keys).toEqual(["register:203.0.113.7", "register:203.0.113.7"]);
});

test("owner sign-in creates only the owner label and issues an iss-bound OAuth code", async () => {
  const s = setup();
  ownerEnv(s);
  const { body: client } = await s.register([REDIRECT]);
  const { response, challenge, verifier } = await ownerAuthorize(s, client.client_id);
  expect(response.status).toBe(303);
  const finish = response.headers.get("Location")!;
  const complete = await s.send(finish);
  expect(complete.status).toBe(303);
  const callback = new URL(complete.headers.get("Location")!);
  expect(callback.searchParams.get("iss")).toBe(BASE);
  expect(callback.searchParams.get("state")).toBe("owner-test");
  expect(s.labels()).toEqual(["owner"]);
  const code = callback.searchParams.get("code")!;
  const exchanged = await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: client.client_id, redirect_uri: REDIRECT, resource: `${BASE}/mcp` });
  expect(exchanged.status).toBe(200);
  const tokens = await exchanged.json() as any;
  s.env.PUBLIC_BASE_URL = BASE;
  expect(await verifyAccess(s.env, `Bearer ${tokens.access_token}`)).toBe("owner");
  expect(await verifyAccess(s.env, `Bearer ${tokens.access_token}`, Date.now(), "https://different.example/mcp")).toBeNull();
  expect(challenge).toHaveLength(43);
});

test("invite and join routes are disabled", async () => {
  const s = setup();
  const invite = s.addInvite();
  expect((await s.send(`/join/${invite}`)).status).toBe(404);
  expect((await s.send(`/mcp/i/${invite}`)).status).toBe(404);
});

test("owner password plus TOTP works once per step; failures use a 15 minute lockout", async () => {
  const s = setup();
  ownerEnv(s);
  const { body: client } = await s.register([REDIRECT]);
  const challenge = s.pkce().challenge;
  const fields = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` });
  const send = (password: string, totp: string) => {
    const form = new URLSearchParams(fields); form.set("password", password); form.set("totp", totp);
    return s.send(`/authorize?${fields}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" }, body: form.toString() });
  };
  expect((await send(ownerPassword, "000000")).status).toBe(403);
  const valid = currentTotp();
  expect((await send(ownerPassword, valid)).status).toBe(303);
  expect((await send(ownerPassword, valid)).status).toBe(403);
  const other = setup(); ownerEnv(other);
  const { body: otherClient } = await other.register([REDIRECT]);
  for (let i = 0; i < 5; i++) expect((await ownerAuthorize(other, otherClient.client_id, REDIRECT, `${BASE}/mcp`, "wrong", "000000")).response.status).toBe(403);
  expect((await ownerAuthorize(other, otherClient.client_id)).response.status).toBe(429);
});

test("resource binding and refresh-token rotation are preserved", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register([REDIRECT]);
  const { response, verifier } = await ownerAuthorize(s, client.client_id);
  const finish = await s.send(response.headers.get("Location")!);
  const callback = new URL(finish.headers.get("Location")!);
  const code = callback.searchParams.get("code")!;
  expect((await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: client.client_id, redirect_uri: REDIRECT, resource: "https://different.example/mcp" })).status).toBe(400);
  const exchanged = await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: client.client_id, redirect_uri: REDIRECT, resource: `${BASE}/mcp` });
  const tokens = await exchanged.json() as any;
  const refreshed = await s.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token,
    client_id: client.client_id, resource: `${BASE}/mcp` });
  expect(refreshed.status).toBe(200);
  expect((await refreshed.json() as any).refresh_token).not.toBe(tokens.refresh_token);
});

test("CIMD requires an allowed host and a redirect present in its document", async () => {
  const s = setup(); ownerEnv(s);
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === "https://chatgpt.com/oauth/client.json") return Response.json({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] });
    return Response.json({ client_name: "bad", redirect_uris: ["https://elsewhere.example/callback"] });
  });
  try {
    const { challenge } = s.pkce();
    const allowed = await s.send(`/authorize?${new URLSearchParams({ response_type: "code", client_id: "https://chatgpt.com/oauth/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` })}`);
    expect(allowed.status).toBe(200);
    const badDocRedirect = await s.send(`/authorize?${new URLSearchParams({ response_type: "code", client_id: "https://claude.ai/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` })}`);
    expect(badDocRedirect.status).toBe(400);
    expect((await s.send(`/authorize?${new URLSearchParams({ response_type: "code", client_id: "https://evil.example/client.json", redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" })}`)).status).toBe(400);
  } finally { fetchMock.mockRestore(); }
});

test("the owner sign-in page has strict CSP and a client-specific form action", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register([REDIRECT], "Client & <unsafe>");
  const { challenge } = s.pkce();
  const params = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` });
  const response = await s.send(`/authorize?${params}`);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(response.headers.get("Content-Security-Policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; form-action 'self' http:\/\/localhost:53124; base-uri 'none'; frame-ancestors 'none'$/);
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(html).not.toMatch(/<script|<img|<link|\ssrc=/i);
  expect(html).toContain("prefers-color-scheme:dark");
  expect(html).toContain('name="password"');
  expect(html).toContain('name="totp"');
});

test("invalid authorization requests render an error page and never redirect", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const { challenge } = s.pkce();
  const bad = [
    s.query("x".repeat(43), challenge),
    s.query(client.client_id, challenge, { redirect_uri: "https://evil.example/cb" }),
    s.query(client.client_id, challenge, { redirect_uri: "http://localhost:53124/other" }),
    s.query(client.client_id, challenge, { response_type: "token" }),
    s.query(client.client_id, challenge, { code_challenge_method: "plain" }),
    s.query(client.client_id, "short"),
    s.query(client.client_id, challenge, { resource: "https://other.example/mcp" }),
  ];
  for (const params of bad) {
    const response = await s.send(`/authorize?${params}`);
    expect(response.status).toBe(400);
    expect(response.headers.get("Location")).toBeNull();
    expect(await response.text()).toContain("This sign-in request is not valid");
  }
});

test("legacy fsk_ keys remain valid without OAuth tokens", async () => {
  const s = setup();
  const key = s.addKey("alwin");
  expect((await s.mcp(key)).status).toBe(200);
  expect(s.names).toEqual(["alwin"]);
  expect((await s.mcp(newKey())).status).toBe(401);
});

test("failed owner logins feed the failed-auth throttle", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  for (let i = 0; i < 5; i++) {
    const attempt = await ownerAuthorize(s, client.client_id, REDIRECT, `${BASE}/mcp`, "wrong password", "000000");
    expect(attempt.response.status).toBe(403);
  }
  expect((await ownerAuthorize(s, client.client_id)).response.status).toBe(429);
});

test("cross-site owner forms are rejected before the password and TOTP are parsed", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const response = await s.send("/authorize", { method: "POST", headers: { Origin: "https://attacker.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "not even a form" });
  expect(response.status).toBe(403);
  expect(await response.text()).toContain("sent from another site");
  expect(s.store.raw.prepare("SELECT last_totp_step FROM owner_auth_state WHERE id = 1").get()).toEqual({ last_totp_step: -1 });
});

test("authorization codes bind PKCE, client and lifetime, then work only once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const redeem = async (clientId = client.client_id) => {
    const { response, verifier } = await ownerAuthorize(s, client.client_id);
    const finish = await s.send(response.headers.get("Location")!);
    const code = new URL(finish.headers.get("Location")!).searchParams.get("code")!;
    return { verifier, code, clientId };
  };
  const first = await redeem();
  expect((await s.tokenCall({ grant_type: "authorization_code", code: first.code, code_verifier: s.pkce().verifier, client_id: first.clientId, redirect_uri: REDIRECT })).status).toBe(400);
  vi.setSystemTime(Date.now() + 31_000);
  const wrongClient = await redeem();
  const otherClient = (await s.register()).body.client_id;
  expect((await s.tokenCall({ grant_type: "authorization_code", code: wrongClient.code, code_verifier: wrongClient.verifier, client_id: otherClient, redirect_uri: REDIRECT })).status).toBe(400);
  vi.setSystemTime(Date.now() + 31_000);
  const expired = await redeem();
  vi.setSystemTime(Date.now() + (CODE_SECONDS + 1) * 1000);
  expect((await s.tokenCall({ grant_type: "authorization_code", code: expired.code, code_verifier: expired.verifier, client_id: expired.clientId, redirect_uri: REDIRECT })).status).toBe(400);
  vi.setSystemTime(Date.now() + 31_000);
  const good = await redeem();
  const fields = { grant_type: "authorization_code", code: good.code, code_verifier: good.verifier, client_id: good.clientId, redirect_uri: REDIRECT, resource: `${BASE}/mcp` };
  expect((await s.tokenCall(fields)).status).toBe(200);
  expect((await s.tokenCall(fields)).status).toBe(400);
});

test("access expires, refresh rotates, and replacement tokens honor the grace period", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const { response, verifier } = await ownerAuthorize(s, client.client_id);
  const finish = await s.send(response.headers.get("Location")!);
  const code = new URL(finish.headers.get("Location")!).searchParams.get("code")!;
  const initial = await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  const tokens = await initial.json() as any;
  vi.setSystemTime(Date.now() + (ACCESS_SECONDS + 1) * 1000);
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  const rotate = (token: string) => s.tokenCall({ grant_type: "refresh_token", refresh_token: token, client_id: client.client_id });
  const replacement = await (await rotate(tokens.refresh_token)).json() as any;
  expect(replacement.refresh_token).not.toBe(tokens.refresh_token);
  expect((await rotate(tokens.refresh_token)).status).toBe(200);
  vi.setSystemTime(Date.now() + (REFRESH_GRACE_SECONDS + 1) * 1000);
  expect((await rotate(tokens.refresh_token)).status).toBe(400);
  expect((await rotate(replacement.refresh_token)).status).toBe(200);
  vi.setSystemTime(Date.now() + (REFRESH_SECONDS + 1) * 1000);
  expect((await rotate(replacement.refresh_token)).status).toBe(400);
});

test("revoking the owner key terminates token use and preissued codes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const { response: pending, verifier: pendingVerifier } = await ownerAuthorize(s, client.client_id);
  const pendingFinish = await s.send(pending.headers.get("Location")!);
  const pendingCode = new URL(pendingFinish.headers.get("Location")!).searchParams.get("code")!;
  vi.setSystemTime(Date.now() + 31_000);
  const { response, verifier } = await ownerAuthorize(s, client.client_id);
  const finish = await s.send(response.headers.get("Location")!);
  const code = new URL(finish.headers.get("Location")!).searchParams.get("code")!;
  const issued = await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  const tokens = await issued.json() as any;
  s.store.raw.prepare("UPDATE api_keys SET revoked = '2026-12-01T00:00:00Z' WHERE label = 'owner'").run();
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  expect((await s.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })).status).toBe(400);
  expect((await s.tokenCall({ grant_type: "authorization_code", code: pendingCode, code_verifier: pendingVerifier, client_id: client.client_id, redirect_uri: REDIRECT })).status).toBe(400);
});

test("OAuth tokens never authenticate diagnostic labels", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const { response, verifier } = await ownerAuthorize(s, client.client_id);
  const finish = await s.send(response.headers.get("Location")!);
  const code = new URL(finish.headers.get("Location")!).searchParams.get("code")!;
  const issued = await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  const tokens = await issued.json() as any;
  expect((await s.mcp(tokens.access_token)).status).toBe(200);
  s.env.DIAGNOSTIC_KEYS = "owner";
  expect((await s.mcp(tokens.access_token)).status).toBe(401);
  expect(s.forwarded).toHaveLength(1);
});

test("unused clients are pruned while clients with live tokens remain", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const s = setup(); ownerEnv(s);
  const { body: active } = await s.register();
  const { response, verifier } = await ownerAuthorize(s, active.client_id);
  const finish = await s.send(response.headers.get("Location")!);
  const code = new URL(finish.headers.get("Location")!).searchParams.get("code")!;
  await s.tokenCall({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: active.client_id, redirect_uri: REDIRECT });
  const idle = (await s.register()).body.client_id;
  vi.setSystemTime(Date.now() + 31 * 86400 * 1000);
  const fresh = (await s.register()).body.client_id;
  const ids = s.store.raw.prepare("SELECT client_id FROM oauth_clients").all().map((row: any) => row.client_id);
  expect(ids).toContain(active.client_id);
  expect(ids).toContain(fresh);
  expect(ids).not.toContain(idle);
});

test("resource URLs on another host or with a query are refused", async () => {
  const s = setup(); ownerEnv(s);
  const { body: client } = await s.register();
  const { challenge } = s.pkce();
  for (const resource of ["https://elsewhere.example/mcp", `${BASE}/mcp?x=1`, `${BASE}/other`]) {
    const response = await s.send(`/authorize?${s.query(client.client_id, challenge, { resource })}`);
    expect(response.status, resource).toBe(400);
    expect(response.headers.get("Location"), resource).toBeNull();
    expect((await s.tokenCall({ grant_type: "refresh_token", refresh_token: "fsr_" + "x".repeat(43), client_id: client.client_id, resource })).status, resource).toBe(400);
  }
});

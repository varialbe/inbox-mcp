import { constantTimeEqual, digest, LABEL_PATTERN } from "./auth";
import { allowed } from "./diagnostic";
import { SECURITY_HEADERS } from "./guard";
import { escape, hashToken, newToken, ONBOARDING_TTL_SECONDS, outcome, page, TOP } from "./setup";
import type { FailedAuthThrottle, Limiter } from "./throttle";
import { OWNER_LABEL, verifyOwnerLogin, type OwnerEnv } from "./owner";

export const ACCESS_PREFIX = "fso_";
export const REFRESH_PREFIX = "fsr_";
export const ACCESS_PATTERN = /^fso_[A-Za-z0-9_-]{43}$/;
const REFRESH_PATTERN = /^fsr_[A-Za-z0-9_-]{43}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:$/;
const BEARER = "bearer ";

export const ACCESS_SECONDS = 3600;
export const REFRESH_SECONDS = 90 * 86400;
export const REFRESH_GRACE_SECONDS = 600;
export const CODE_SECONDS = 120;
export const MAX_OAUTH_BODY_BYTES = 16 * 1024;
const CLIENT_IDLE_SECONDS = 30 * 86400;
const MAX_IDLE_CLIENTS = 1000;
const MAX_REDIRECT_URIS = 5;
const MAX_URI_LENGTH = 512;
const MAX_STATE_LENGTH = 1024;

export const AUTHORIZE_PATH = "/authorize";
export const FINISH_PREFIX = "/authorize/finish/";
export const FINISH_SECONDS = ONBOARDING_TTL_SECONDS + 300;
const TOKEN_PATH = "/token";
const REGISTER_PATH = "/register";
export const RESOURCE_PATH = "/mcp";
const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1"];
const REFUSED_SCHEMES = ["http:", "javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "ftp:", "ws:", "wss:", "view-source:"];

export interface OAuthEnv {
  DB: D1Database;
  AUTH_FAILURES?: Limiter;
  DIAGNOSTIC_KEYS?: string;
  CIMD_ALLOWED_HOSTS?: string;
  OAUTH_REDIRECT_ALLOWLIST?: string;
  PUBLIC_BASE_URL?: string;
  OWNER_PASSWORD_HASH?: string;
  OWNER_TOTP_SECRET?: string;
}

export interface OAuthContext {
  env: OAuthEnv;
  origin: string;
  client: string;
  guard: FailedAuthThrottle;
  now: () => number;
  readBody: (request: Request) => Promise<string | null>;
}

interface ClientRow {
  client_id: string;
  name: string;
  redirect_uris: string;
}

interface Asked {
  resource: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  challenge: string;
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

const oauthError = (status: number, error: string, extra: Record<string, string> = {}): Response => json(status, { error }, extra);

async function s256(text: string): Promise<string> {
  let raw = "";
  for (const byte of new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const isResourcePath = (pathname: string): boolean => pathname === RESOURCE_PATH;

export const resourceMetadataUrl = (origin: string, pathname: string = RESOURCE_PATH): string => `${origin}${RESOURCE_METADATA_PATH}${pathname}`;

export function accessToken(header: string | null): string | null {
  if (!header || !header.toLowerCase().startsWith(BEARER)) return null;
  const token = header.slice(BEARER.length).trim();
  return ACCESS_PATTERN.test(token) ? token : null;
}

export async function verifyAccess(env: OAuthEnv, header: string | null, now: number = Date.now(), audience?: string): Promise<string | null> {
  const token = accessToken(header);
  if (!token) return null;
  const row = await env.DB.prepare(
    "SELECT k.label, t.resource FROM oauth_tokens t JOIN api_keys k ON k.id = t.key_id"
    + " WHERE t.sha256 = ? AND t.kind = 'access' AND t.expires > ? AND k.revoked IS NULL",
  ).bind(await hashToken(token), seconds(now)).first<{ label: string; resource: string }>();
  const expectedAudience = audience ?? (env.PUBLIC_BASE_URL ? `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}${RESOURCE_PATH}` : undefined);
  if (!row || !LABEL_PATTERN.test(row.label) || allowed(env.DIAGNOSTIC_KEYS, row.label) || (expectedAudience && row.resource !== expectedAudience)) return null;
  return row.label;
}

function parsedRedirect(text: unknown): URL | null {
  if (typeof text !== "string" || !text || text.length > MAX_URI_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:") return url.hostname ? url : null;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.includes(url.hostname) ? url : null;
  return SCHEME_PATTERN.test(url.protocol) && !REFUSED_SCHEMES.includes(url.protocol) ? url : null;
}

const isLoopback = (url: URL): boolean => url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);

function redirectRegistered(registered: string[], asked: string): boolean {
  const url = parsedRedirect(asked);
  if (!url) return false;
  if (registered.includes(asked)) return true;
  if (!isLoopback(url)) return false;
  return registered.some((entry) => {
    const known = parsedRedirect(entry);
    return known !== null && isLoopback(known) && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
  });
}

function formTarget(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.origin : url.protocol;
}

function returnPlace(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === "https:") return url.host;
  if (url.protocol === "http:") return "an app on this computer";
  return `the ${url.protocol.slice(0, -1)} app`;
}

function resourceUrl(origin: string, value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.origin === origin && !url.hash && !url.search && isResourcePath(url.pathname) ? url : null;
}

const resourceMatches = (origin: string, value: string): boolean => resourceUrl(origin, value) !== null;

const publicOrigin = (ctx: OAuthContext): string => {
  try { return new URL(ctx.env.PUBLIC_BASE_URL ?? ctx.origin).origin; } catch { return ctx.origin; }
};

async function findClient(db: D1Database, clientId: string | null): Promise<{ id: string; name: string; redirectUris: string[] } | null> {
  if (!clientId || !SECRET_PATTERN.test(clientId)) return null;
  const row = await db.prepare("SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = ?").bind(clientId).first<ClientRow>();
  if (!row) return null;
  let uris: unknown;
  try {
    uris = JSON.parse(row.redirect_uris);
  } catch {
    return null;
  }
  return Array.isArray(uris) ? { id: row.client_id, name: row.name, redirectUris: uris.filter((uri) => typeof uri === "string") } : null;
}

const allowedRedirects = (ctx: OAuthContext): string[] => (ctx.env.OAUTH_REDIRECT_ALLOWLIST ?? [
  "https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/",
  "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
  "http://localhost", "http://127.0.0.1",
].join(",")).split(",").map((value) => value.trim()).filter(Boolean);

function allowlistedRedirect(uri: string, ctx: OAuthContext): boolean {
  const parsed = parsedRedirect(uri);
  if (!parsed) return false;
  return allowedRedirects(ctx).some((entry) => {
    if (entry === "http://localhost" || entry === "http://127.0.0.1") return isLoopback(parsed) && parsed.hostname === entry.slice("http://".length);
    return entry.endsWith("/") ? uri.startsWith(entry) : uri === entry;
  });
}

const cimdCache = new Map<string, { expires: number; value: { id: string; name: string; redirectUris: string[] } | null }>();

async function cimdClient(clientId: string, ctx: OAuthContext): Promise<{ id: string; name: string; redirectUris: string[] } | null> {
  const cached = cimdCache.get(clientId);
  if (cached && cached.expires > ctx.now()) return cached.value;
  let url: URL;
  try { url = new URL(clientId); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return null;
  const hosts = (ctx.env.CIMD_ALLOWED_HOSTS ?? "chatgpt.com,claude.ai").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (!hosts.includes(url.hostname.toLowerCase())) return null;
  try {
    const response = await fetch(url.href, { signal: AbortSignal.timeout(5000), redirect: "manual", headers: { Accept: "application/json" } });
    if (!response.ok || response.status >= 300) return null;
    const declared = Number(response.headers.get("Content-Length") ?? 0);
    if (declared > 64 * 1024 || !response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 64 * 1024) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const metadata = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const uris = metadata.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every((uri) => typeof uri === "string" && parsedRedirect(uri))) return null;
    const name = typeof metadata.client_name === "string" ? metadata.client_name.slice(0, 100) : "";
    const value = { id: clientId, name, redirectUris: uris as string[] };
    while (cimdCache.size >= 1000) cimdCache.delete(cimdCache.keys().next().value as string);
    cimdCache.set(clientId, { expires: ctx.now() + 60 * 60 * 1000, value });
    return value;
  } catch {
    cimdCache.set(clientId, { expires: ctx.now() + 60 * 60 * 1000, value: null });
    return null;
  }
}

async function askedFrom(params: URLSearchParams, ctx: OAuthContext): Promise<Asked | string> {
  const clientId = params.get("client_id");
  const client = clientId && SECRET_PATTERN.test(clientId) ? await findClient(ctx.env.DB, clientId) : (clientId ? await cimdClient(clientId, ctx) : null);
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!client || !redirectRegistered(client.redirectUris, redirectUri) || !allowlistedRedirect(redirectUri, ctx)) return "Your MCP client is not registered here. Remove the server from the client, add it again and retry.";
  if (params.get("response_type") !== "code") return "Your MCP client asked for a sign-in type that this server does not support.";
  const challenge = params.get("code_challenge") ?? "";
  if (!SECRET_PATTERN.test(challenge) || params.get("code_challenge_method") !== "S256") return "Your MCP client did not send a PKCE S256 challenge.";
  const resource = params.get("resource") ?? "";
  const audienceOrigin = publicOrigin(ctx);
  const target = resource ? resourceUrl(audienceOrigin, resource) : null;
  if (resource && target === null) return "Your MCP client asked for access to a different server.";
  const state = params.get("state") ?? "";
  if (state.length > MAX_STATE_LENGTH) return "Your MCP client sent a state value that is too long.";
  return { resource: resource || `${audienceOrigin}${RESOURCE_PATH}`, clientId: client.id, clientName: client.name, redirectUri, state, challenge };
}

const hidden = (name: string, value: string): string => `<input type="hidden" name="${name}" value="${escape(value)}">`;

function signInForm(asked: Asked, error: string): string {
  const notice = error ? `<p class="notice" role="alert">${escape(error)}</p>` : "";
  const who = asked.clientName ? `<b>${escape(asked.clientName)}</b>` : "Your MCP client";
  return `${TOP}<h1>Owner sign in</h1>`
    + `<p class="lead">${who} wants to use flatsearch. After you sign in, this page sends you back to ${escape(returnPlace(asked.redirectUri))}.</p>${notice}`
    + `<form method="post" action="${AUTHORIZE_PATH}">`
    + hidden("response_type", "code") + hidden("client_id", asked.clientId) + hidden("redirect_uri", asked.redirectUri)
    + (asked.resource ? hidden("resource", asked.resource) : "") + hidden("state", asked.state) + hidden("code_challenge", asked.challenge) + hidden("code_challenge_method", "S256")
    + `<div class="field"><label for="password">Owner password</label><input id="password" name="password" type="password" required autocomplete="current-password"></div>`
    + `<div class="field"><label for="totp">Authenticator code</label><input id="totp" name="totp" type="text" required inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code"></div>`
    + `<button type="submit">Sign in</button></form>`;
}

const refusal = (status: number, heading: string, text: string): Promise<Response> => page(status, heading, outcome(false, heading, escape(text)));

async function authorizationError(params: URLSearchParams, ctx: OAuthContext, description: string): Promise<Response> {
  const clientId = params.get("client_id");
  const redirectUri = params.get("redirect_uri") ?? "";
  const client = clientId && SECRET_PATTERN.test(clientId) ? await findClient(ctx.env.DB, clientId) : (clientId ? await cimdClient(clientId, ctx) : null);
  if (client && redirectRegistered(client.redirectUris, redirectUri) && allowlistedRedirect(redirectUri, ctx)) {
    const back = new URL(redirectUri);
    back.searchParams.set("error", "invalid_request");
    back.searchParams.set("error_description", description.slice(0, 200));
    const state = params.get("state") ?? "";
    if (state.length <= MAX_STATE_LENGTH && state) back.searchParams.set("state", state);
    back.searchParams.set("iss", ctx.origin);
    return leave(back.href);
  }
  return refusal(400, "This sign-in request is not valid", description);
}

async function newKey(ctx: OAuthContext, label: string): Promise<number | null> {
  if (allowed(ctx.env.DIAGNOSTIC_KEYS, label)) return null;
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const created = `${new Date(ctx.now()).toISOString().slice(0, 19)}Z`;
  const row = await ctx.env.DB.prepare(
    "INSERT INTO api_keys (label, salt, sha256, created) SELECT ?, ?, ?, ?"
    + " WHERE NOT EXISTS (SELECT 1 FROM api_keys WHERE label = ?) RETURNING id",
  ).bind(label, salt, await digest(salt, `fsk_${newToken()}`), created, label).first<{ id: number }>();
  return row?.id ?? null;
}

async function activeKey(ctx: OAuthContext, label: string): Promise<number | null> {
  if (!LABEL_PATTERN.test(label) || allowed(ctx.env.DIAGNOSTIC_KEYS, label)) return null;
  const row = await ctx.env.DB.prepare("SELECT id FROM api_keys WHERE label = ? AND revoked IS NULL").bind(label).first<{ id: number }>();
  return row?.id ?? null;
}

const leave = (location: string): Response => new Response(null, { status: 303, headers: { ...SECURITY_HEADERS, Location: location } });

async function finish(request: Request, token: string, ctx: OAuthContext): Promise<Response> {
  const expired = (): Promise<Response> => refusal(400, "This sign-in has expired", "Start the sign-in again from your MCP client.");
  if (request.method !== "GET" || !SECRET_PATTERN.test(token)) return expired();
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const row = await db.prepare("DELETE FROM oauth_finishes WHERE sha256 = ? RETURNING key_id, client_id, redirect_uri, challenge, state, expires, resource")
    .bind(await hashToken(token)).first<{ key_id: number; client_id: string; redirect_uri: string; challenge: string; state: string; expires: number; resource: string }>();
  if (!row || row.expires <= now) return expired();
  const key = await db.prepare("SELECT id FROM api_keys WHERE id = ? AND revoked IS NULL").bind(row.key_id).first<{ id: number }>();
  if (!key) return expired();
  const code = newToken();
  await db.prepare("INSERT INTO oauth_codes (sha256, key_id, client_id, redirect_uri, challenge, expires, resource) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(await hashToken(code), row.key_id, row.client_id, row.redirect_uri, row.challenge, now + CODE_SECONDS, row.resource).run();
  const back = new URL(row.redirect_uri);
  back.searchParams.set("code", code);
  if (row.state) back.searchParams.set("state", row.state);
  back.searchParams.set("iss", ctx.origin);
  return leave(back.href);
}

export async function authorize(request: Request, url: URL, ctx: OAuthContext): Promise<Response> {
  if (url.pathname.startsWith(FINISH_PREFIX)) return finish(request, url.pathname.slice(FINISH_PREFIX.length), ctx);
  if (request.method === "GET") {
    const asked = await askedFrom(url.searchParams, ctx);
    if (typeof asked === "string") return authorizationError(url.searchParams, ctx, asked);
    return page(200, "Sign in to flatsearch", signInForm(asked, ""), formTarget(asked.redirectUri));
  }
  if (request.method !== "POST") {
    const response = await refusal(405, "Method not allowed", "Start the sign-in again from your MCP client.");
    response.headers.set("Allow", "GET, POST");
    return response;
  }
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) {
    const response = await refusal(429, "Too many attempts", "Wait a minute, then start the sign-in again from your MCP client.");
    response.headers.set("Retry-After", String(wait));
    return response;
  }
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== "null" && origin !== ctx.origin) return refusal(403, "This sign-in request is not valid", "The form was sent from another site.");
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return refusal(415, "This sign-in request is not valid", "Start the sign-in again from your MCP client.");
  }
  const text = await ctx.readBody(request);
  if (text === null) return refusal(413, "This sign-in request is not valid", "The form is too large.");
  const params = new URLSearchParams(text);
  const asked = await askedFrom(params, ctx);
  if (typeof asked === "string") return authorizationError(params, ctx, asked);
  const target = formTarget(asked.redirectUri);
  const again = (status: number, message: string): Promise<Response> => page(status, "Sign in to flatsearch", signInForm(asked, message), target);
  const refuse = async (): Promise<Response> => {
    if (await ctx.guard.fail(ctx.client, ctx.env.AUTH_FAILURES)) console.warn(`blocked ${ctx.client} after repeated failed sign-ins`);
    return again(403, "The password or authenticator code is not valid.");
  };
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const password = params.get("password") ?? "";
  const totp = params.get("totp") ?? "";
  const auth = await verifyOwnerLogin(ctx.env as OwnerEnv, password, totp, ctx.now(), {
    consumeTotpStep: async (stepNumber) => {
      const saved = await db.prepare("UPDATE owner_auth_state SET last_totp_step = ? WHERE id = 1 AND last_totp_step < ?")
        .bind(stepNumber, stepNumber).run();
      return saved.meta.changes === 1;
    },
  });
  if (!auth) return refuse();
  let keyId = await activeKey(ctx, OWNER_LABEL);
  if (keyId === null) keyId = await newKey(ctx, OWNER_LABEL);
  if (keyId === null) return again(500, "Owner sign-in is unavailable. Contact the server administrator.");
  const finishToken = newToken();
  await db.batch([
    db.prepare("DELETE FROM oauth_finishes WHERE expires <= ?").bind(now),
    db.prepare("INSERT INTO oauth_finishes (sha256, key_id, client_id, redirect_uri, challenge, state, expires, resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(await hashToken(finishToken), keyId, asked.clientId, asked.redirectUri, asked.challenge, asked.state, now + FINISH_SECONDS, asked.resource),
  ]);
  console.log("owner sign-in succeeded");
  return leave(`${FINISH_PREFIX}${finishToken}`);
}

async function issue(db: D1Database, keyId: number, clientId: string, resource: string, now: number): Promise<Response> {
  const access = `${ACCESS_PREFIX}${newToken()}`;
  const refresh = `${REFRESH_PREFIX}${newToken()}`;
  const insert = "INSERT INTO oauth_tokens (sha256, kind, key_id, client_id, expires, resource) VALUES (?, ?, ?, ?, ?, ?)";
  await db.batch([
    db.prepare("DELETE FROM oauth_tokens WHERE expires <= ?").bind(now),
    db.prepare("DELETE FROM oauth_codes WHERE expires <= ?").bind(now),
    db.prepare(insert).bind(await hashToken(access), "access", keyId, clientId, now + ACCESS_SECONDS, resource),
    db.prepare(insert).bind(await hashToken(refresh), "refresh", keyId, clientId, now + REFRESH_SECONDS, resource),
  ]);
  return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh }, { Pragma: "no-cache" });
}

async function token(request: Request, ctx: OAuthContext): Promise<Response> {
  if (request.method !== "POST") return oauthError(405, "invalid_request", { Allow: "POST" });
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) return oauthError(429, "temporarily_unavailable", { "Retry-After": String(wait) });
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return oauthError(400, "invalid_request");
  const text = await ctx.readBody(request);
  if (text === null) return oauthError(413, "invalid_request");
  const params = new URLSearchParams(text);
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const refuse = async (error: string): Promise<Response> => {
    if (await ctx.guard.fail(ctx.client, ctx.env.AUTH_FAILURES)) console.warn(`blocked ${ctx.client} after repeated failed token requests`);
    return oauthError(400, error);
  };
  const clientId = params.get("client_id") ?? "";
  const resource = params.get("resource");
  if (resource !== null && !resourceMatches(publicOrigin(ctx), resource)) return oauthError(400, "invalid_target");
  const grant = params.get("grant_type");
  if (grant === "authorization_code") {
    const code = params.get("code") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    if (!SECRET_PATTERN.test(code) || !VERIFIER_PATTERN.test(verifier) || (!SECRET_PATTERN.test(clientId) && !clientId.startsWith("https://"))) return refuse("invalid_grant");
    const row = await db.prepare("DELETE FROM oauth_codes WHERE sha256 = ? RETURNING key_id, client_id, redirect_uri, challenge, expires, resource")
      .bind(await hashToken(code)).first<{ key_id: number; client_id: string; redirect_uri: string; challenge: string; expires: number; resource: string }>();
    if (!row || row.expires <= now || row.client_id !== clientId || (resource !== null && resource !== row.resource)) return refuse("invalid_grant");
    const redirectUri = params.get("redirect_uri");
    if (redirectUri !== null && redirectUri !== row.redirect_uri) return refuse("invalid_grant");
    if (!constantTimeEqual(await s256(verifier), row.challenge)) return refuse("invalid_grant");
    const key = await db.prepare("SELECT id FROM api_keys WHERE id = ? AND revoked IS NULL").bind(row.key_id).first<{ id: number }>();
    if (!key) return refuse("invalid_grant");
    return issue(db, row.key_id, clientId, row.resource, now);
  }
  if (grant === "refresh_token") {
    const refresh = params.get("refresh_token") ?? "";
    if (!REFRESH_PATTERN.test(refresh)) return refuse("invalid_grant");
    const hash = await hashToken(refresh);
    const row = await db.prepare(
      "SELECT t.key_id, t.client_id, t.resource FROM oauth_tokens t JOIN api_keys k ON k.id = t.key_id"
      + " WHERE t.sha256 = ? AND t.kind = 'refresh' AND t.expires > ? AND k.revoked IS NULL",
    ).bind(hash, now).first<{ key_id: number; client_id: string; resource: string }>();
    if (!row || row.client_id !== clientId || (resource !== null && resource !== row.resource)) return refuse("invalid_grant");
    await db.prepare("UPDATE oauth_tokens SET expires = MIN(expires, ?) WHERE sha256 = ?").bind(now + REFRESH_GRACE_SECONDS, hash).run();
    return issue(db, row.key_id, clientId, row.resource, now);
  }
  return oauthError(400, "unsupported_grant_type");
}

async function register(request: Request, ctx: OAuthContext): Promise<Response> {
  if (request.method !== "POST") return oauthError(405, "invalid_request", { Allow: "POST" });
  const wait = ctx.guard.retryAfter(ctx.client);
  if (wait) return oauthError(429, "temporarily_unavailable", { "Retry-After": String(wait) });
  if (ctx.env.AUTH_FAILURES) {
    const within = await ctx.env.AUTH_FAILURES.limit({ key: `register:${ctx.client}` }).then((result) => result.success, () => true);
    if (!within) return oauthError(429, "temporarily_unavailable", { "Retry-After": "60" });
  }
  const text = await ctx.readBody(request);
  if (text === null) return oauthError(413, "invalid_client_metadata");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError(400, "invalid_client_metadata");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return oauthError(400, "invalid_client_metadata");
  const { redirect_uris: uris, client_name: clientName } = body as Record<string, unknown>;
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS || !uris.every((uri) => typeof uri === "string" && allowlistedRedirect(uri, ctx))) {
    return oauthError(400, "invalid_redirect_uri");
  }
  const name = typeof clientName === "string" ? clientName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) : "";
  const db = ctx.env.DB;
  const now = seconds(ctx.now());
  const clientId = newToken();
  const idle = "client_id NOT IN (SELECT client_id FROM oauth_tokens) AND client_id NOT IN (SELECT client_id FROM oauth_codes)"
    + " AND client_id NOT IN (SELECT client_id FROM oauth_finishes)";
  await db.batch([
    db.prepare(`DELETE FROM oauth_clients WHERE created < ? AND ${idle}`).bind(now - CLIENT_IDLE_SECONDS),
    db.prepare(`DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE ${idle} ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET ?)`)
      .bind(MAX_IDLE_CLIENTS - 1),
    db.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, created) VALUES (?, ?, ?, ?)").bind(clientId, name, JSON.stringify(uris), now),
  ]);
  return json(201, {
    client_id: clientId, client_id_issued_at: now, client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  });
}

function metadata(request: Request, body: unknown): Response {
  return request.method === "GET" ? json(200, body) : oauthError(405, "invalid_request", { Allow: "GET" });
}

export async function oauthRoute(request: Request, url: URL, ctx: OAuthContext): Promise<Response | null> {
  const path = url.pathname;
  if (path === RESOURCE_METADATA_PATH || (path.startsWith(RESOURCE_METADATA_PATH) && isResourcePath(path.slice(RESOURCE_METADATA_PATH.length)))) {
    return metadata(request, {
      resource: `${ctx.origin}${path.slice(RESOURCE_METADATA_PATH.length) || RESOURCE_PATH}`, authorization_servers: [ctx.origin], bearer_methods_supported: ["header"], resource_name: "flatsearch",
    });
  }
  if (path === SERVER_METADATA_PATH) {
    return metadata(request, {
      issuer: ctx.origin,
      authorization_endpoint: `${ctx.origin}${AUTHORIZE_PATH}`,
      token_endpoint: `${ctx.origin}${TOKEN_PATH}`,
      registration_endpoint: `${ctx.origin}${REGISTER_PATH}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  }
  if (path === TOKEN_PATH) return token(request, ctx);
  if (path === REGISTER_PATH) return register(request, ctx);
  return null;
}

import { hashToken, newToken, TOKEN_PATTERN, type DurableStore } from "../setup";

export const LOGIN_LINK_TTL_SECONDS = 15 * 60;
export const LOGIN_SESSION_TTL_SECONDS = 30 * 60;
export const LOGIN_COOKIE_NAME = "inbox_login";
export const LOGIN_COOKIE_PATH = "/login";

const LINK_PREFIX = "login-link:";
const SESSION_PREFIX = "login-session:";

export interface LoginStore {
  putLink(hash: string, expiresAt: number): Promise<void>;
  hasLink(hash: string, now: number): Promise<boolean>;
  consumeLink(hash: string, now: number): Promise<boolean>;
  putSession(hash: string, expiresAt: number): Promise<void>;
  hasSession(hash: string, now: number): Promise<boolean>;
  deleteSession(hash: string): Promise<void>;
}

export function durableLoginStore(storage: DurableStore): LoginStore {
  return {
    async putLink(hash, expiresAt) {
      await storage.put(`${LINK_PREFIX}${hash}`, { expiresAt });
    },
    async hasLink(hash, now) {
      const rec = await storage.get<{ expiresAt: number }>(`${LINK_PREFIX}${hash}`);
      if (!rec) return false;
      if (rec.expiresAt <= now) {
        await storage.delete(`${LINK_PREFIX}${hash}`);
        return false;
      }
      return true;
    },
    async consumeLink(hash, now) {
      const rec = await storage.get<{ expiresAt: number }>(`${LINK_PREFIX}${hash}`);
      await storage.delete(`${LINK_PREFIX}${hash}`);
      return Boolean(rec && rec.expiresAt > now);
    },
    async putSession(hash, expiresAt) {
      await storage.put(`${SESSION_PREFIX}${hash}`, { expiresAt });
    },
    async hasSession(hash, now) {
      const rec = await storage.get<{ expiresAt: number }>(`${SESSION_PREFIX}${hash}`);
      if (!rec) return false;
      if (rec.expiresAt <= now) {
        await storage.delete(`${SESSION_PREFIX}${hash}`);
        return false;
      }
      return true;
    },
    async deleteSession(hash) {
      await storage.delete(`${SESSION_PREFIX}${hash}`);
    },
  };
}

export function d1LoginStore(db: D1Database): LoginStore {
  return {
    async putLink(hash, expiresAt) {
      await db.prepare("INSERT OR REPLACE INTO login_links (sha256, expires_at) VALUES (?, ?)").bind(hash, expiresAt).run();
    },
    async hasLink(hash, now) {
      const row = await db.prepare("SELECT expires_at FROM login_links WHERE sha256 = ?").bind(hash).first<{ expires_at: number }>();
      if (!row) return false;
      if (row.expires_at <= now) {
        await db.prepare("DELETE FROM login_links WHERE sha256 = ?").bind(hash).run();
        return false;
      }
      return true;
    },
    async consumeLink(hash, now) {
      const row = await db.prepare("DELETE FROM login_links WHERE sha256 = ? AND expires_at > ? RETURNING sha256").bind(hash, now).first<{ sha256: string }>();
      return Boolean(row);
    },
    async putSession(hash, expiresAt) {
      await db.prepare("INSERT OR REPLACE INTO login_sessions (sha256, expires_at) VALUES (?, ?)").bind(hash, expiresAt).run();
    },
    async hasSession(hash, now) {
      const row = await db.prepare("SELECT expires_at FROM login_sessions WHERE sha256 = ?").bind(hash).first<{ expires_at: number }>();
      if (!row) return false;
      if (row.expires_at <= now) {
        await db.prepare("DELETE FROM login_sessions WHERE sha256 = ?").bind(hash).run();
        return false;
      }
      return true;
    },
    async deleteSession(hash) {
      await db.prepare("DELETE FROM login_sessions WHERE sha256 = ?").bind(hash).run();
    },
  };
}

export interface MintedLoginLink {
  url: string;
  expires_in_seconds: number;
}

export interface MintLoginDeps {
  store: LoginStore;
  baseUrl: string;
  now?: () => number;
}

export async function mintLoginLink(deps: MintLoginDeps): Promise<MintedLoginLink> {
  const now = deps.now ?? Date.now;
  const token = newToken();
  const hash = await hashToken(token);
  await deps.store.putLink(hash, now() + LOGIN_LINK_TTL_SECONDS * 1000);
  const base = deps.baseUrl.replace(/\/+$/, "");
  return {
    url: `${base}/login/${token}`,
    expires_in_seconds: LOGIN_LINK_TTL_SECONDS,
  };
}

export async function isLoginLinkValid(store: LoginStore, token: string, now: number = Date.now()): Promise<boolean> {
  if (!TOKEN_PATTERN.test(token)) return false;
  return store.hasLink(await hashToken(token), now);
}

export async function consumeLoginLink(store: LoginStore, token: string, now: number = Date.now()): Promise<boolean> {
  if (!TOKEN_PATTERN.test(token)) return false;
  return store.consumeLink(await hashToken(token), now);
}

export function buildLoginCookie(sessionId: string): string {
  return `${LOGIN_COOKIE_NAME}=${sessionId}; HttpOnly; Secure; SameSite=Strict; Path=${LOGIN_COOKIE_PATH}; Max-Age=${LOGIN_SESSION_TTL_SECONDS}`;
}

export async function createLoginSession(store: LoginStore, now: number = Date.now()): Promise<{ id: string; cookie: string; expiresAt: number }> {
  const id = newToken();
  const hash = await hashToken(id);
  const expiresAt = now + LOGIN_SESSION_TTL_SECONDS * 1000;
  await store.putSession(hash, expiresAt);
  return { id, cookie: buildLoginCookie(id), expiresAt };
}

export function readCookie(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      const value = part.slice(eq + 1).trim();
      return value || null;
    }
  }
  return null;
}

export async function verifyLoginSessionCookie(store: LoginStore, cookieHeader: string | null | undefined, now: number = Date.now()): Promise<boolean> {
  const sessionId = readCookie(cookieHeader, LOGIN_COOKIE_NAME);
  if (!sessionId || !TOKEN_PATTERN.test(sessionId)) return false;
  return store.hasSession(await hashToken(sessionId), now);
}

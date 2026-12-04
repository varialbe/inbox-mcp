// Short-lived, single-use download links (attachments, screenshots).
// Shared contract for feat/cache-sync-attachments and feat/browse-agent. Files are AES-GCM
// encrypted at rest with a key derived from ACCOUNT_ENC_KEY; only the SHA-256 of the token is stored.
import { SECURITY_HEADERS } from "../guard";

export const DOWNLOAD_PREFIX = "/dl/";
export const DEFAULT_TTL_SECONDS = 300;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const HKDF_INFO = "inbox-mcp-files-v1";

export interface StoredFile {
  url: string;
  expires_in_seconds: number;
  filename: string;
  mime: string;
  size: number;
}

export interface FileVaultDeps {
  db: D1Database;
  secret: string | undefined;
  baseUrl: string;
  now?: () => number;
}

const encoder = new TextEncoder();

const toHex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string): Promise<string> => toHex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
const newToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Keeps a filename safe for Content-Disposition: no path, no control chars, bounded length. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f"\;]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned || "file";
}

export class FileVault {
  private keyPromise: Promise<CryptoKey> | null = null;
  private readonly now: () => number;
  private readonly baseUrl: string;

  constructor(private readonly deps: FileVaultDeps) {
    this.now = deps.now ?? Date.now;
    this.baseUrl = deps.baseUrl.replace(/\/+$/, "");
  }

  private key(): Promise<CryptoKey> {
    if (!this.deps.secret) throw new Error("ACCOUNT_ENC_KEY is not configured");
    this.keyPromise ??= (async () => {
      const material = await crypto.subtle.importKey("raw", encoder.encode(this.deps.secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(HKDF_INFO) },
        material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
      );
    })();
    return this.keyPromise;
  }

  /** Stores bytes and returns a one-time URL valid for ttlSeconds (default 5 min). */
  async put(bytes: Uint8Array, mime: string, filename: string, ttlSeconds = DEFAULT_TTL_SECONDS, maxDownloads = 1): Promise<StoredFile> {
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error(`file too large (${bytes.byteLength} bytes, max ${MAX_FILE_BYTES})`);
    const now = this.now();
    await this.deps.db.prepare("DELETE FROM files WHERE expires <= ?").bind(now).run();
    const token = newToken();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(token) }, await this.key(), bytes));
    const blob = new Uint8Array(iv.length + sealed.length);
    blob.set(iv); blob.set(sealed, iv.length);
    const name = safeFilename(filename);
    const type = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime) ? mime.toLowerCase() : "application/octet-stream";
    await this.deps.db.prepare("INSERT INTO files (token_sha256, created, expires, downloads_left, mime, filename, size, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(await sha256(token), now, now + ttlSeconds * 1000, Math.max(1, maxDownloads), type, name, bytes.byteLength, blob).run();
    return { url: `${this.baseUrl}${DOWNLOAD_PREFIX}${token}`, expires_in_seconds: ttlSeconds, filename: name, mime: type, size: bytes.byteLength };
  }

  /** Returns the file and spends one download, or null when unknown, expired or used up. */
  async take(token: string): Promise<{ bytes: Uint8Array; mime: string; filename: string } | null> {
    if (!TOKEN_PATTERN.test(token)) return null;
    const hash = await sha256(token);
    const row = await this.deps.db.prepare(
      "UPDATE files SET downloads_left = downloads_left - 1 WHERE token_sha256 = ? AND expires > ? AND downloads_left > 0 RETURNING mime, filename, data, downloads_left",
    ).bind(hash, this.now()).first<{ mime: string; filename: string; data: ArrayBuffer | Uint8Array; downloads_left: number }>();
    if (!row) return null;
    if (row.downloads_left <= 0) await this.deps.db.prepare("DELETE FROM files WHERE token_sha256 = ?").bind(hash).run();
    const blob = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(0, 12), additionalData: encoder.encode(token) }, await this.key(), blob.slice(12));
      return { bytes: new Uint8Array(plain), mime: row.mime, filename: row.filename };
    } catch {
      return null;
    }
  }
}

/** GET /dl/<token>. Untrusted content: never rendered as HTML; only plain images inline. */
export async function handleDownload(request: Request, url: URL, vault: FileVault): Promise<Response> {
  if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { ...SECURITY_HEADERS, Allow: "GET" } });
  const file = await vault.take(url.pathname.slice(DOWNLOAD_PREFIX.length));
  if (!file) return new Response("not found or expired", { status: 404, headers: SECURITY_HEADERS });
  const inline = INLINE_IMAGE_TYPES.has(file.mime);
  const encoded = encodeURIComponent(file.filename);
  return new Response(file.bytes, {
    status: 200,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Content-Type": inline ? file.mime : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${encoded}"; filename*=UTF-8''${encoded}`,
      "Content-Length": String(file.bytes.byteLength),
    },
  });
}

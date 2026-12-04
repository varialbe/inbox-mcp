import type { DatabaseSync } from "node:sqlite";

export class NodeKVNamespace {
  private readonly db: DatabaseSync;
  private cleanupTimer: NodeJS.Timeout;
  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)");
    this.cleanupTimer = setInterval(() => this.cleanup(), 60_000);
    this.cleanupTimer.unref();
  }
  async get<T = string>(key: string, type?: "text" | "json" | "arrayBuffer" | "stream"): Promise<T | null> {
    const row = this.db.prepare("SELECT value, expires_at FROM kv WHERE key = ?").get(key) as { value: string; expires_at: number | null } | undefined;
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
      return null;
    }
    if (type === "json") return JSON.parse(row.value) as T;
    return row.value as T;
  }
  async put(key: string, value: string, options: { expiration?: number; expirationTtl?: number } = {}): Promise<void> {
    const expires = options.expiration !== undefined ? options.expiration * 1000
      : options.expirationTtl !== undefined ? Date.now() + options.expirationTtl * 1000 : null;
    this.db.prepare("INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at")
      .run(key, value, expires);
  }
  async delete(key: string): Promise<void> { this.db.prepare("DELETE FROM kv WHERE key = ?").run(key); }
  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{ keys: { name: string; expiration?: number }[]; list_complete: boolean; cursor?: string }> {
    const limit = Math.max(1, Math.min(options.limit ?? 1000, 1000));
    this.cleanup();
    const prefix = options.prefix ?? "";
    const rows = this.db.prepare("SELECT key, expires_at FROM kv WHERE key LIKE ? AND key > ? ORDER BY key LIMIT ?")
      .all(`${prefix.replace(/[\\%_]/g, "\\$&").replace(/\*/g, "%")}%`, options.cursor ?? "", limit + 1) as { key: string; expires_at: number | null }[];
    const more = rows.length > limit;
    const selected = rows.slice(0, limit);
    return { keys: selected.map((row) => ({ name: row.key, ...(row.expires_at === null ? {} : { expiration: Math.floor(row.expires_at / 1000) }) })),
      list_complete: !more, ...(more ? { cursor: selected.at(-1)?.key } : {}) };
  }
  cleanup(): void { this.db.prepare("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ?").run(Date.now()); }
  close(): void { clearInterval(this.cleanupTimer); }
}

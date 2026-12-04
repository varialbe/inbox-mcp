import type { DatabaseSync } from "node:sqlite";
import type { Limiter } from "../throttle";

export class SQLiteRateLimiter implements Limiter {
  constructor(private readonly db: DatabaseSync, private readonly maximum = 20, private readonly windowMs = 60_000) {
    db.exec("CREATE TABLE IF NOT EXISTS auth_rate_limits (key TEXT NOT NULL, at INTEGER NOT NULL)");
    db.exec("CREATE INDEX IF NOT EXISTS auth_rate_limits_at ON auth_rate_limits(at)");
  }
  async limitKey(key: string): Promise<{ success: boolean }> { return this.limit({ key }); }
  async limit(options: { key: string }): Promise<{ success: boolean }> {
    const now = Date.now();
    this.db.prepare("DELETE FROM auth_rate_limits WHERE at <= ?").run(now - this.windowMs);
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM auth_rate_limits WHERE key=? AND at > ?").get(options.key, now - this.windowMs) as { count: number };
    if (row.count >= this.maximum) return { success: false };
    this.db.prepare("INSERT INTO auth_rate_limits(key,at) VALUES(?,?)").run(options.key, now);
    return { success: true };
  }
}

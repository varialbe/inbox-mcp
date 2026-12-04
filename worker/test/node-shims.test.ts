import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeD1Database, applyMigrations } from "../src/node/d1";
import { NodeDurableObjectNamespace, RuntimeDurableObject } from "../src/node/durable";
import { NodeKVNamespace } from "../src/node/kv";
import { SQLiteRateLimiter } from "../src/node/ratelimit";

const temporary: string[] = [];
function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), "inbox-mcp-test-"));
  temporary.push(path);
  return path;
}
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe("Node runtime shims", () => {
  it("rolls back every statement when a D1 batch fails", async () => {
    const raw = new DatabaseSync(":memory:");
    const db = new NodeD1Database(raw);
    db.exec("CREATE TABLE sample (value TEXT UNIQUE)");
    await expect(db.batch([db.prepare("INSERT INTO sample VALUES (?)").bind("first"), db.prepare("INSERT INTO sample VALUES (?)").bind("first")]))
      .rejects.toThrow();
    expect(await db.prepare("SELECT value FROM sample").all()).toMatchObject({ results: [] });
    raw.close();
  });

  it("expires KV values when their TTL has passed", async () => {
    const raw = new DatabaseSync(":memory:");
    const kv = new NodeKVNamespace(raw);
    await kv.put("short", "value", { expirationTtl: 0.01 });
    expect(await kv.get("short")).toBe("value");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await kv.get("short")).toBeNull();
    kv.close(); raw.close();
  });

  it("allows twenty auth failures per key in a rolling minute", async () => {
    const raw = new DatabaseSync(":memory:");
    const limiter = new SQLiteRateLimiter(raw);
    for (let attempt = 0; attempt < 20; attempt++) expect(await limiter.limit({ key: "client-a" })).toEqual({ success: true });
    expect(await limiter.limit({ key: "client-a" })).toEqual({ success: false });
    expect(await limiter.limit({ key: "client-b" })).toEqual({ success: true });
    raw.close();
  });

  it("runs alarms that were persisted before the process restarted", async () => {
    const path = join(tempDir(), "state.sqlite");
    const rawA = new DatabaseSync(path);
    let fired = 0;
    class AlarmObject extends RuntimeDurableObject {
      override async alarm(): Promise<void> { fired += 1; }
    }
    const first = new NodeDurableObjectNamespace(rawA, {}, AlarmObject);
    await first.get(first.idFromName("persisted")).ctx.storage.setAlarm(Date.now() + 40);
    first.close(); rawA.close();

    const rawB = new DatabaseSync(path);
    const restarted = new NodeDurableObjectNamespace(rawB, {}, AlarmObject);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fired).toBe(1);
    restarted.close(); rawB.close();
  });

  it("applies each migration once", () => {
    const db = new DatabaseSync(":memory:");
    applyMigrations(db); applyMigrations(db);
    expect((db.prepare("SELECT name FROM _migrations ORDER BY name").all() as { name: string }[])).toHaveLength(readdirSync(join(import.meta.dirname, "..", "migrations")).filter((f) => f.endsWith(".sql")).length);
    db.close();
  });
});

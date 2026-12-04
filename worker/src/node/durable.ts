import type { DatabaseSync } from "node:sqlite";

type StorageOptions = { prefix?: string; limit?: number; reverse?: boolean };
export class SQLiteDurableStorage {
  constructor(private readonly db: DatabaseSync, private readonly namespace: string, private readonly changed: () => void = () => {}) {
    db.exec("CREATE TABLE IF NOT EXISTS durable_values (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(namespace,key)); CREATE TABLE IF NOT EXISTS durable_alarms (namespace TEXT PRIMARY KEY, scheduled_at INTEGER NOT NULL)");
  }
  async get<T = unknown>(key: string): Promise<T | undefined> {
    const row = this.db.prepare("SELECT value FROM durable_values WHERE namespace=? AND key=?").get(this.namespace, key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.db.prepare("INSERT INTO durable_values(namespace,key,value) VALUES(?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value")
      .run(this.namespace, key, JSON.stringify(value));
  }
  async delete(key: string): Promise<boolean> { return Number(this.db.prepare("DELETE FROM durable_values WHERE namespace=? AND key=?").run(this.namespace, key).changes) > 0; }
  async list<T = unknown>(options: StorageOptions = {}): Promise<Map<string, T>> {
    const order = options.reverse ? "DESC" : "ASC";
    const prefix = options.prefix ?? "";
    const rows = this.db.prepare(`SELECT key,value FROM durable_values WHERE namespace=? AND key LIKE ? ORDER BY key ${order} LIMIT ?`)
      .all(this.namespace, `${prefix.replace(/[\\%_]/g, "\\$&")}%`, options.limit ?? -1) as { key: string; value: string }[];
    return new Map(rows.map(({ key, value }) => [key, JSON.parse(value) as T]));
  }
  async getAlarm(): Promise<number | null> {
    const row = this.db.prepare("SELECT scheduled_at FROM durable_alarms WHERE namespace=?").get(this.namespace) as { scheduled_at: number } | undefined;
    return row?.scheduled_at ?? null;
  }
  async setAlarm(when: number | Date): Promise<void> {
    const scheduled = when instanceof Date ? when.getTime() : when;
    this.db.prepare("INSERT INTO durable_alarms(namespace,scheduled_at) VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET scheduled_at=excluded.scheduled_at").run(this.namespace, scheduled);
    this.changed();
  }
  async deleteAlarm(): Promise<void> { this.db.prepare("DELETE FROM durable_alarms WHERE namespace=?").run(this.namespace); this.changed(); }
}

export class NodeDurableObjectState {
  readonly storage: SQLiteDurableStorage;
  constructor(db: DatabaseSync, namespace: string, changed: () => void) { this.storage = new SQLiteDurableStorage(db, namespace, changed); }
  waitUntil(promise: Promise<unknown>): void { void promise.catch((error) => console.error("background task failed:", error)); }
}

export class RuntimeDurableObject<Env = unknown> {
  constructor(readonly env: Env, readonly ctx: NodeDurableObjectState) {}
  async fetch(_request: Request): Promise<Response> { return new Response("Not found", { status: 404 }); }
  async alarm(): Promise<void> {}
}

export interface DurableInstance {
  fetch(request: Request): Promise<Response>;
}

export class NodeDurableObjectNamespace<T extends DurableInstance> {
  private readonly instances = new Map<string, T>();
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly db: DatabaseSync, private readonly env: unknown, private readonly ObjectClass: new (env: any, ctx: any) => T) {
    db.exec("CREATE TABLE IF NOT EXISTS durable_values (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(namespace,key)); CREATE TABLE IF NOT EXISTS durable_alarms (namespace TEXT PRIMARY KEY, scheduled_at INTEGER NOT NULL)");
    this.schedule();
  }
  idFromName(name: string): { toString(): string; name: string } { return { name, toString: () => name }; }
  get(id: { toString(): string; name?: string }): T {
    const name = id.name ?? id.toString();
    let instance = this.instances.get(name);
    if (!instance) {
      instance = new this.ObjectClass(this.env, new NodeDurableObjectState(this.db, name, () => this.schedule())) as T;
      this.instances.set(name, instance);
    }
    return instance;
  }
  private schedule(): void {
    const next = this.db.prepare("SELECT MIN(scheduled_at) as at FROM durable_alarms").get() as { at: number | null };
    if (this.timer) clearTimeout(this.timer);
    if (next.at === null) { this.timer = undefined; return; }
    this.timer = setTimeout(() => void this.runDue(), Math.max(0, Math.min(next.at - Date.now(), 2_147_000_000)));
    this.timer.unref();
  }
  private async runDue(): Promise<void> {
    const due = this.db.prepare("SELECT namespace FROM durable_alarms WHERE scheduled_at <= ?").all(Date.now()) as { namespace: string }[];
    for (const { namespace } of due) {
      await new SQLiteDurableStorage(this.db, namespace).deleteAlarm();
      try {
        const instance = this.get(this.idFromName(namespace));
        await (instance as unknown as { alarm(): Promise<void> }).alarm();
      } catch (error) { console.error(`durable alarm failed: ${error instanceof Error ? error.message : "unknown error"}`); }
    }
    this.schedule();
  }
  close(): void { if (this.timer) clearTimeout(this.timer); }
}


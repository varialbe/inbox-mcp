import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openDatabase } from "./db";

type Result<T = unknown> = { results: T[]; success: true; meta: { changes: number; last_row_id?: number } };

export class NodeD1Statement {
  constructor(private readonly db: DatabaseSync, private readonly sql: string, private readonly values: unknown[] = []) {}
  bind(...values: unknown[]): NodeD1Statement { return new NodeD1Statement(this.db, this.sql, values); }
  private execute<T>(): Result<T> {
    const statement = this.db.prepare(this.sql);
    const params = this.values as SQLInputValue[];
    if (/^\s*(SELECT|WITH|PRAGMA|EXPLAIN)/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql)) {
      const results = statement.all(...params) as T[];
      return { results, success: true, meta: { changes: results.length } };
    }
    const info = statement.run(...params);
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const row = this.execute<Record<string, unknown>>().results[0];
    if (!row) return null;
    return (columnName ? row[columnName] : row) as T;
  }
  async all<T = Record<string, unknown>>(): Promise<Result<T>> { return this.execute<T>(); }
  async run(): Promise<Result> { return this.execute(); }
  raw<T = unknown[]>(): Promise<T[]> { return Promise.resolve(this.execute<T>().results); }
}

export class NodeD1Database {
  constructor(readonly raw: DatabaseSync = openDatabase()) {}
  prepare(sql: string): NodeD1Statement { return new NodeD1Statement(this.raw, sql); }
  async batch<T = unknown>(statements: NodeD1Statement[]): Promise<Result<T>[]> {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => (statement as unknown as { execute: () => Result<T> }).execute());
      this.raw.exec("COMMIT");
      return results;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }
  exec(sql: string): { count: number; duration: number } {
    this.raw.exec(sql);
    return { count: 0, duration: 0 };
  }
}

export function applyMigrations(db: DatabaseSync): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const directory = [resolve(here, "migrations"), resolve(here, "../migrations"), resolve(here, "../../migrations")]
    .find((candidate) => existsSync(candidate));
  if (!directory) throw new Error("SQLite migrations directory not found");
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  const applied = new Set((db.prepare("SELECT name FROM _migrations").all() as { name: string }[]).map(({ name }) => name));
  for (const name of readdirSync(directory).filter((file) => /^\d+.*\.sql$/.test(file)).sort()) {
    if (applied.has(name)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(readFileSync(join(directory, name), "utf8"));
      db.prepare("INSERT INTO _migrations (name) VALUES (?)").run(name);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

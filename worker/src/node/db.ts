import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const databases = new Map<string, DatabaseSync>();

export function openDatabase(dataDir = process.env.DATA_DIR || "./data"): DatabaseSync {
  const path = resolve(dataDir, "inbox-mcp.sqlite");
  let db = databases.get(path);
  if (!db) {
    mkdirSync(dirname(path), { recursive: true });
    db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    databases.set(path, db);
  }
  return db;
}

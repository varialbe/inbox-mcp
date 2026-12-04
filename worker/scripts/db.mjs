import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(process.env.DATA_DIR || "./data");
mkdirSync(dataDir, { recursive: true });
export const db = new DatabaseSync(join(dataDir, "inbox-mcp.sqlite"));
db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
const applied = new Set(db.prepare("SELECT name FROM _migrations").all().map(({ name }) => name));
for (const name of readdirSync(join(root, "..", "migrations")).filter((file) => /^\d+.*\.sql$/.test(file)).sort()) {
  if (applied.has(name)) continue;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(readFileSync(join(root, "..", "migrations", name), "utf8"));
    db.prepare("INSERT INTO _migrations(name) VALUES(?)").run(name);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

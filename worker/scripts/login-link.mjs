#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(ROOT, "..");
const TTL_MS = 15 * 60 * 1000;

function loadDotEnv(path) {
  if (!existsSync(path)) return;
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadDotEnv(join(REPO_ROOT, ".env"));
loadDotEnv(join(ROOT, ".env"));

function resolveDbPath() {
  if (process.env.SQLITE_PATH) return process.env.SQLITE_PATH;
  const dataDir = process.env.DATA_DIR || (existsSync(join(REPO_ROOT, "data")) ? join(REPO_ROOT, "data") : join(ROOT, "data"));
  if (existsSync(dataDir)) {
    const found = readdirSync(dataDir)
      .filter((name) => name.endsWith(".db") || name.endsWith(".sqlite"))
      .sort()[0];
    if (found) return join(dataDir, found);
  }
  return join(dataDir, "inbox.db");
}

const baseUrl = (process.env.PUBLIC_BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const dbPath = resolveDbPath();
mkdirSync(dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS login_links (
    sha256 TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS login_links_expires ON login_links (expires_at);
`);

const now = Date.now();
const expiresAt = now + TTL_MS;
const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");

db.prepare("DELETE FROM login_links WHERE expires_at <= ?").run(now);
db.prepare("INSERT INTO login_links (sha256, expires_at) VALUES (?, ?)").run(hash, expiresAt);
db.close();

console.log(`${baseUrl}/login/${token}`);
console.error(`Einmal-Link gültig bis ${new Date(expiresAt).toISOString()} (15 Min.)`);

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE = process.env.FLATSEARCH_DB || "flatsearch-db";
const LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COUNT = /^\d{1,6}$/;
const LOCAL_WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const WRANGLER = process.env.WRANGLER || (existsSync(LOCAL_WRANGLER) ? LOCAL_WRANGLER : "wrangler");
const VALUE_FLAGS = ["--uses", "--expires", "--label"];
const DEFAULT_USES = 1;
const DEFAULT_EXPIRES_DAYS = 7;
const USAGE = [
  "usage: npm run keys -- add <label> | revoke <label> | list",
  "       npm run keys -- invite create [--uses N] [--expires DAYS] [--label <existing label>]",
  "       npm run keys -- invite list | invite revoke <id>",
  `  --uses N        sign-ins the code allows, 0 for no limit (default ${DEFAULT_USES})`,
  `  --expires DAYS  days until the code expires, 0 for never (default ${DEFAULT_EXPIRES_DAYS})`,
  "  --label L       the code signs in to the existing key label L instead of creating a new one",
  "  append --local for the wrangler dev database",
].join("\n");

function fail(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const target = args.includes("--local") ? "--local" : "--remote";
const flags = {};
const words = [];
for (let at = 0; at < args.length; at++) {
  const arg = args[at];
  if (arg === "--local") continue;
  if (VALUE_FLAGS.includes(arg)) flags[arg.slice(2)] = args[++at] ?? "";
  else if (arg.startsWith("--")) fail(USAGE);
  else words.push(arg);
}
const [command, first, second] = words;

function sql(statement) {
  let output;
  try {
    output = execFileSync(WRANGLER, ["d1", "execute", DATABASE, target, "--json", "--command", statement],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    fail(`wrangler d1 execute failed:\n${error.stderr || error.message}`);
  }
  return JSON.parse(output.slice(output.indexOf("[")))[0];
}

const now = () => new Date().toISOString().slice(0, 19) + "Z";
const epoch = () => Math.floor(Date.now() / 1000);
const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);

function checked(value) {
  if (!LABEL.test(value ?? "")) fail("label must be 1 to 32 characters: lowercase letters, digits, '-' or '_'");
  return value;
}

function count(name, fallback) {
  const value = flags[name];
  if (value === undefined) return fallback;
  if (!COUNT.test(value)) fail(`--${name} must be a whole number`);
  return Number(value);
}

function inviteState(row, at) {
  if (row.revoked) return "revoked";
  if (row.expires !== null && row.expires <= at) return "expired";
  if (row.max_uses !== null && row.uses >= row.max_uses) return "used up";
  return "active";
}

function invite() {
  if (first === "create") {
    const uses = count("uses", DEFAULT_USES);
    const days = count("expires", DEFAULT_EXPIRES_DAYS);
    const bound = flags.label === undefined ? null : checked(flags.label);
    if (bound && !sql(`SELECT 1 FROM api_keys WHERE label = '${bound}' AND revoked IS NULL`).results.length) fail(`no active key labelled '${bound}'`);
    const code = `fsi_${randomBytes(15).toString("base64url")}`;
    const hash = createHash("sha256").update(code).digest("hex");
    const created = epoch();
    const expires = days ? created + days * 86400 : null;
    sql(`INSERT INTO invites (sha256, label, max_uses, created, expires) VALUES ('${hash}', ${bound ? `'${bound}'` : "NULL"}, ${uses || "NULL"}, ${created}, ${expires ?? "NULL"})`);
    console.log(code);
    console.error(`${uses ? `${uses} use${uses === 1 ? "" : "s"}` : "unlimited uses"}, ${expires ? `expires ${day(expires)}` : "never expires"}`
      + `${bound ? `, signs in to '${bound}'` : ", creates a new label per sign-in"}`);
  } else if (first === "list") {
    const at = epoch();
    for (const row of sql("SELECT id, label, max_uses, uses, created, expires, revoked FROM invites ORDER BY id").results) {
      console.log([
        `#${row.id}`, inviteState(row, at), `used ${row.uses}/${row.max_uses ?? "unlimited"}`, `created ${day(row.created)}`,
        row.expires === null ? "never expires" : `expires ${day(row.expires)}`, row.label ? `signs in to ${row.label}` : "new labels",
      ].join("\t"));
    }
  } else if (first === "revoke") {
    if (!COUNT.test(second ?? "")) fail("invite revoke needs the id that 'invite list' shows");
    const changed = sql(`UPDATE invites SET revoked = ${epoch()} WHERE id = ${Number(second)} AND revoked IS NULL RETURNING id`).results;
    if (!changed.length) fail(`no active invite #${second}`);
    console.log(`revoked invite #${second}`);
  } else {
    fail(USAGE);
  }
}

if (command === "add") {
  const name = checked(first);
  if (sql(`SELECT 1 FROM api_keys WHERE label = '${name}' AND revoked IS NULL`).results.length) {
    fail(`an active key labelled '${name}' exists; revoke it first`);
  }
  const key = `fsk_${randomBytes(32).toString("base64url")}`;
  const salt = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex");
  sql(`INSERT INTO api_keys (label, salt, sha256, created) VALUES ('${name}', '${salt}', '${hash}', '${now()}')`);
  console.log(key);
} else if (command === "revoke") {
  const name = checked(first);
  const changed = sql(`UPDATE api_keys SET revoked = '${now()}' WHERE label = '${name}' AND revoked IS NULL RETURNING id`).results;
  if (!changed.length) fail(`no active key labelled '${name}'`);
  const ids = changed.map((row) => Number(row.id)).join(", ");
  sql(`DELETE FROM oauth_tokens WHERE key_id IN (${ids})`);
  sql(`DELETE FROM oauth_codes WHERE key_id IN (${ids})`);
  sql(`DELETE FROM oauth_finishes WHERE key_id IN (${ids})`);
  console.log(`revoked ${name}`);
} else if (command === "list") {
  for (const row of sql("SELECT label, created, revoked, invite_id FROM api_keys ORDER BY id").results) {
    console.log(`${row.label}\tcreated ${row.created}\t${row.revoked ? `revoked ${row.revoked}` : "active"}\t${row.invite_id ? `invite #${row.invite_id}` : "key"}`);
  }
} else if (command === "invite") {
  invite();
} else {
  fail(USAGE);
}

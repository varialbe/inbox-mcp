#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
if (process.env.WRANGLER) {
  await import("./keys-wrangler.mjs");
  process.exit(0);
}
const { db } = await import("./db.mjs");

const [command, label = "owner"] = process.argv.slice(2);
const valid = /^[a-z0-9][a-z0-9_-]{0,31}$/;
if (command === "add") {
  if (!valid.test(label)) { console.error("label must be 1 to 32 lowercase letters, digits, '-' or '_'"); process.exit(1); }
  if (db.prepare("SELECT 1 FROM api_keys WHERE label=? AND revoked IS NULL").get(label)) {
    console.error(`an active key labelled '${label}' exists; revoke it first`); process.exit(1);
  }
  const key = `fsk_${randomBytes(32).toString("base64url")}`;
  const salt = randomBytes(16).toString("hex");
  const sha256 = createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex");
  db.prepare("INSERT INTO api_keys(label,salt,sha256,created) VALUES(?,?,?,?)").run(label, salt, sha256, new Date().toISOString().slice(0, 19) + "Z");
  console.log(key);
} else if (command === "list") {
  for (const row of db.prepare("SELECT label, created, revoked FROM api_keys ORDER BY id").all()) {
    console.log(`${row.label}\tcreated ${row.created}\t${row.revoked ? `revoked ${row.revoked}` : "active"}`);
  }
} else if (command === "revoke") {
  if (!valid.test(label)) { console.error("usage: npm run keys -- revoke <label>"); process.exit(1); }
  const result = db.prepare("UPDATE api_keys SET revoked=? WHERE label=? AND revoked IS NULL").run(new Date().toISOString().slice(0, 19) + "Z", label);
  if (!Number(result.changes)) { console.error(`no active key labelled '${label}'`); process.exit(1); }
  console.log(`revoked ${label}`);
} else {
  console.error("usage: npm run keys -- add [label] | list | revoke <label>");
  process.exitCode = 1;
}

import { randomBytes, scryptSync } from "node:crypto";
import { stdin, stdout } from "node:process";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const secretBytes = randomBytes(20);
let bits = "";
for (const byte of secretBytes) bits += byte.toString(2).padStart(8, "0");
let secret = "";
for (let i = 0; i < bits.length; i += 5) secret += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];

const password = await new Promise((resolve, reject) => {
  if (!stdin.isTTY) return reject(new Error("Run npm run owner:init from an interactive terminal."));
  stdout.write("Owner password: ");
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  const onData = (key) => {
    if (key[0] === 3) { cleanup(); reject(new Error("Cancelled.")); }
    else if (key[0] === 13 || key[0] === 10) { cleanup(); stdout.write("\n"); resolve(value); }
    else if (key[0] === 127 || key[0] === 8) value = value.slice(0, -1);
    else if (key[0] >= 32) value += key.toString("utf8");
  };
  function cleanup() { stdin.off("data", onData); stdin.setRawMode(false); stdin.pause(); }
  stdin.on("data", onData);
});

if (password.length < 14) throw new Error("Use a password with at least 14 characters.");
const salt = randomBytes(16);
const n = 16384, r = 8, p = 1;
const hash = scryptSync(password, salt, 32, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
const encoded = `scrypt$${n}$${r}$${p}$${salt.toString("base64")}$${hash.toString("base64")}`;
const uri = `otpauth://totp/inbox-mcp:owner?secret=${secret}&issuer=inbox-mcp&algorithm=SHA1&digits=6&period=30`;
console.log(`\nOWNER_PASSWORD_HASH='${encoded}'`);
console.log(`OWNER_TOTP_SECRET=${secret}`);
console.log(`\nAdd these lines to the private .env file. Keep the TOTP URI private:\n${uri}`);

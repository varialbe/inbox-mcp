import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export interface OwnerEnv {
  /** scrypt hash: scrypt$N$r$p$saltB64$hashB64 */
  OWNER_PASSWORD_HASH?: string;
  /** RFC 6238 Base32 secret. */
  OWNER_TOTP_SECRET?: string;
}

export interface TotpReplayStore {
  consumeTotpStep(step: number): Promise<boolean>;
}

export function d1TotpReplayStore(db: D1Database): TotpReplayStore {
  return {
    consumeTotpStep: async (step) => {
      const saved = await db.prepare("UPDATE owner_auth_state SET last_totp_step = ? WHERE id = 1 AND last_totp_step < ?")
        .bind(step, step).run();
      return saved.meta.changes === 1;
    },
  };
}

export const OWNER_LABEL = "owner";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function hashOwnerPassword(password: string): string {
  const salt = randomBytes(16);
  const n = 16384, r = 8, p = 1;
  const hash = scryptSync(password, salt, 32, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${n}$${r}$${p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyPassword(encoded: string | undefined, password: string): boolean {
  if (!encoded) return false;
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  if (![n, r, p].every(Number.isSafeInteger) || n < 2 || n > 1_048_576 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  try {
    const salt = Buffer.from(parts[4], "base64");
    const expected = Buffer.from(parts[5], "base64");
    if (salt.length < 8 || expected.length !== 32) return false;
    const actual = scryptSync(password, salt, expected.length, { N: n, r, p, maxmem: Math.max(64 * 1024 * 1024, 256 * n * r) });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function decodeBase32(secret: string): Buffer | null {
  const normalized = secret.toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) return null;
  let bits = "";
  for (const char of normalized) bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
  const bytes: number[] = [];
  for (let at = 0; at + 8 <= bits.length; at += 8) bytes.push(parseInt(bits.slice(at, at + 8), 2));
  return Buffer.from(bytes);
}

export function totpAt(secret: string, step: number): string | null {
  const key = decodeBase32(secret);
  if (!key || !Number.isSafeInteger(step) || step < 0) return null;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return binary.toString().padStart(6, "0");
}

export async function verifyOwnerLogin(
  env: OwnerEnv,
  password: string,
  code: string,
  now: number = Date.now(),
  replay?: TotpReplayStore,
): Promise<boolean> {
  const passwordOk = verifyPassword(env.OWNER_PASSWORD_HASH, password);
  if (!passwordOk || !/^\d{6}$/.test(code) || !env.OWNER_TOTP_SECRET || !replay) return false;
  const currentStep = Math.floor(now / 30_000);
  for (const step of [currentStep, currentStep - 1, currentStep + 1]) {
    const expected = totpAt(env.OWNER_TOTP_SECRET, step);
    if (!expected) return false;
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return replay.consumeTotpStep(step);
  }
  return false;
}

export function newTotpSecret(): string {
  const bytes = randomBytes(20);
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let secret = "";
  for (let at = 0; at < bits.length; at += 5) secret += BASE32[parseInt(bits.slice(at, at + 5).padEnd(5, "0"), 2)];
  return secret;
}

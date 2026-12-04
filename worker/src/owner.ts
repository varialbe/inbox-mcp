// Owner (single user) authentication: password + TOTP.
// Contract shared by feat/owner-auth (implements it) and feat/login-browser (uses it).
// Implemented in feat/owner-auth. Until then every check fails closed.

export interface OwnerEnv {
  /** scrypt hash of the owner password, format "scrypt$N$r$p$saltB64$hashB64". */
  OWNER_PASSWORD_HASH?: string;
  /** Base32 TOTP secret (RFC 6238, SHA-1, 6 digits, 30 s). */
  OWNER_TOTP_SECRET?: string;
}

/** Single owner label used for vault/session storage. */
export const OWNER_LABEL = "owner";

/**
 * Returns true only if password AND current TOTP code are valid.
 * Must be constant-time for the password, accept TOTP window ±1 step,
 * and reject a TOTP step that was already used (replay protection).
 */
export async function verifyOwnerLogin(_env: OwnerEnv, _password: string, _code: string, _now: number = Date.now()): Promise<boolean> {
  return false;
}

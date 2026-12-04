import { expect, test } from "vitest";
import { hashOwnerPassword, totpAt, verifyOwnerLogin } from "../src/owner";

const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("RFC 6238 SHA-1 test values produce six digit TOTP codes", () => {
  expect(totpAt(secret, 1)).toBe("287082");
  expect(totpAt(secret, Math.floor(59 / 30))).toBe("287082");
  expect(totpAt(secret, Math.floor(1_111_111_109 / 30))).toBe("081804");
});

test("owner password and TOTP are checked and a TOTP step cannot be replayed", async () => {
  const passwordHash = hashOwnerPassword("a long test-only owner password");
  const consumed = new Set<number>();
  const replay = { consumeTotpStep: async (step: number) => !consumed.has(step) && (consumed.add(step), true) };
  const now = 30_000;
  const code = totpAt(secret, 2)!;
  const env = { OWNER_PASSWORD_HASH: passwordHash, OWNER_TOTP_SECRET: secret };
  expect(await verifyOwnerLogin(env, "incorrect", code, now, replay)).toBe(false);
  expect(await verifyOwnerLogin(env, "a long test-only owner password", code, now, replay)).toBe(true);
  expect(await verifyOwnerLogin(env, "a long test-only owner password", code, now, replay)).toBe(false);
});

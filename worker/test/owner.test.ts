import { expect, test } from "vitest";
import { d1TotpReplayStore, hashOwnerPassword, totpAt, verifyOwnerLogin } from "../src/owner";
import { fakeD1 } from "./helpers/d1";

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

test("owner login fails closed without a TOTP replay store", async () => {
  const env = { OWNER_PASSWORD_HASH: hashOwnerPassword("a long test-only owner password"), OWNER_TOTP_SECRET: secret };
  expect(await verifyOwnerLogin(env, "a long test-only owner password", totpAt(secret, 2)!, 60_000)).toBe(false);
});

test("the D1 TOTP replay store allows each step once", async () => {
  const db = fakeD1();
  const replay = d1TotpReplayStore(db.db);
  expect(await replay.consumeTotpStep(10)).toBe(true);
  expect(await replay.consumeTotpStep(10)).toBe(false);
  expect(await replay.consumeTotpStep(9)).toBe(false);
  expect(await replay.consumeTotpStep(11)).toBe(true);
});

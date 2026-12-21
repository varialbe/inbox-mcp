import { expect, test } from "vitest";
import { CacheSync, SESSION_INVALID_RETRY_MS } from "../src/cache/sync";
import { looksSignedIn } from "../src/browser/heal";
import { nextAlarmAt, MIN_ALARM_GAP_MS } from "../src/index";
import { fakeD1 } from "./helpers/d1";

test("an invalid session pushes next_run_at forward instead of leaving it due", async () => {
  const { db, raw } = fakeD1();
  const now = Date.UTC(2026, 0, 15, 12); // 13:00 Berlin, outside quiet hours
  raw.prepare("INSERT INTO sync_state(platform,next_run_at) VALUES('wggesucht',?)").run(now - 1000);
  const accounts = { sessionStatus: async () => ({ sites: { wggesucht: { valid: false } } }) } as any;
  const result = await new CacheSync(db, accounts, { now: () => now }).run("wggesucht");
  expect(result.wggesucht).toMatchObject({ skipped: true, reason: "session_invalid" });
  const row = raw.prepare("SELECT next_run_at FROM sync_state WHERE platform='wggesucht'").get() as { next_run_at: number };
  expect(row.next_run_at).toBe(now + SESSION_INVALID_RETRY_MS);
});

test("the keepalive alarm is never scheduled in the past or later than 30 minutes", () => {
  const now = 1_000_000;
  expect(nextAlarmAt(now, now - 5_000)).toBe(now + MIN_ALARM_GAP_MS);
  expect(nextAlarmAt(now, null)).toBe(now + 30 * 60 * 1000);
  expect(nextAlarmAt(now, now + 5 * 60 * 1000)).toBe(now + 5 * 60 * 1000);
});

test("recognises a signed-in inbox page per site", () => {
  expect(looksSignedIn("wggesucht", "https://www.wg-gesucht.de/nachrichten.html", '<div data-csrf_token="abcdefgh12">')).toBe(true);
  expect(looksSignedIn("wggesucht", "https://www.wg-gesucht.de/", '<div data-csrf_token="abcdefgh12">')).toBe(false);
  expect(looksSignedIn("kleinanzeigen", "https://www.kleinanzeigen.de/m-nachrichten.html", "")).toBe(true);
  expect(looksSignedIn("kleinanzeigen", "https://www.kleinanzeigen.de/m-einloggen.html?targetUrl=x", "")).toBe(false);
  expect(looksSignedIn("immoscout", "https://www.immobilienscout24.de/nachrichten-manager/", "")).toBe(true);
  expect(looksSignedIn("immoscout", "https://sso.immobilienscout24.de/sso/login", "")).toBe(false);
});

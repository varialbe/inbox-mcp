import { expect, test } from "vitest";

import { HEALTH_ALERT_AFTER_MS, watchHealth, type SyncHealthRow } from "../src/notify/health";
import { memoryStorage, scriptedFetch } from "./helpers/memory";

const TG_ENV = { TELEGRAM_BOT_TOKEN: "123456:fake-bot-token", TELEGRAM_CHAT_ID: "987654321" };
const HOUR = 3_600_000;

function harness() {
  const storage = memoryStorage();
  const clock = { at: 50_000_000_000 };
  const { fetcher, calls } = scriptedFetch(() => ({ status: 200, json: { ok: true } }));
  const resets: string[] = [];
  const run = (results: Record<string, string>, syncRows: SyncHealthRow[] = []) => watchHealth({
    results: results as any,
    syncRows,
    storage,
    env: TG_ENV,
    now: () => clock.at,
    fetcher,
    resetSync: async (site) => { resets.push(site); },
  });
  return { storage, clock, calls, resets, run };
}

test("a keepalive failing for two hours alerts once per cooldown and reports recovery", async () => {
  const h = harness();
  expect((await h.run({ kleinanzeigen: "failed", wggesucht: "alive" })).alerted).toEqual([]);
  h.clock.at += HOUR;
  expect((await h.run({ kleinanzeigen: "failed" })).alerted).toEqual([]);
  expect(h.calls).toHaveLength(0);

  h.clock.at += HOUR;
  expect((await h.run({ kleinanzeigen: "failed" })).alerted).toEqual(["kleinanzeigen"]);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0].body.text).toContain("Kleinanzeigen");
  expect(h.calls[0].body.text).toContain("Keepalive");

  h.clock.at += HOUR;
  expect((await h.run({ kleinanzeigen: "failed" })).alerted).toEqual([]);
  expect(h.calls).toHaveLength(1);

  h.clock.at += HOUR;
  const back = await h.run({ kleinanzeigen: "alive" });
  expect(back.recovered).toEqual(["kleinanzeigen"]);
  expect(h.calls).toHaveLength(2);
  expect(h.calls[1].body.text).toContain("läuft wieder");

  h.clock.at += HOUR;
  expect(await h.run({ kleinanzeigen: "alive" })).toEqual({ alerted: [], recovered: [], syncReset: [] });
  expect(h.calls).toHaveLength(2);
});

test("a keepalive that comes back clears a pending sync backoff", async () => {
  const h = harness();
  await h.run({ immoscout: "failed" });
  h.clock.at += 10 * 60_000;
  const row: SyncHealthRow = { platform: "immoscout", last_ok_at: h.clock.at - HOUR, last_error: "Error: Network failure", backoff_until: h.clock.at + 5 * HOUR };
  const outcome = await h.run({ immoscout: "alive" }, [row]);
  expect(outcome.syncReset).toEqual(["immoscout"]);
  expect(h.resets).toEqual(["immoscout"]);
});

test("a sync without success for two hours alerts even while the keepalive is alive", async () => {
  const h = harness();
  const row = (okAgo: number): SyncHealthRow => ({ platform: "wggesucht", last_ok_at: h.clock.at - okAgo, last_error: "Error: blocked", backoff_until: h.clock.at + HOUR });
  expect((await h.run({ wggesucht: "alive" }, [row(HOUR)])).alerted).toEqual([]);
  expect((await h.run({ wggesucht: "alive" }, [row(HEALTH_ALERT_AFTER_MS + 1)])).alerted).toEqual(["wggesucht"]);
  expect(h.calls[0].body.text).toContain("Postfach-Sync");
  expect(h.resets).toEqual([]);
});

test("ended sessions are left to the login notification", async () => {
  const h = harness();
  await h.run({ wggesucht: "ended" });
  h.clock.at += 5 * HOUR;
  expect((await h.run({ wggesucht: "ended" })).alerted).toEqual([]);
  expect(h.calls).toHaveLength(0);
});

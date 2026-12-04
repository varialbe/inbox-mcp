import { expect, test } from "vitest";
import { startCacheSyncScheduler } from "../src/node/cacheScheduler";

test("cache scheduler seeds randomized first runs, runs due platforms every minute and stops", async () => {
  const statements: string[] = [];
  const inserted: unknown[][] = [];
  let due = [{ platform: "wggesucht" as const }, { platform: "immoscout" as const }];
  const db = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        run(...values: unknown[]) { inserted.push(values); },
        all() { return due; },
      };
    },
  };
  let tick: (() => void) | undefined;
  let intervalMs = 0;
  let cleared = false;
  const timer = { unref() {} };
  const schedule = ((handler: () => void, delay: number) => {
    tick = handler;
    intervalMs = delay;
    return timer;
  }) as unknown as typeof setInterval;
  const clear = (() => { cleared = true; }) as unknown as typeof clearInterval;
  const ran: string[] = [];
  const now = 1_000_000;

  const scheduler = startCacheSyncScheduler(db, async (platform) => { ran.push(platform); }, {
    now: () => now,
    random: () => 0.5,
    setInterval: schedule,
    clearInterval: clear,
  });

  expect(inserted).toEqual([
    ["kleinanzeigen", now + 3 * 60_000],
    ["wggesucht", now + 3 * 60_000],
    ["immoscout", now + 3 * 60_000],
  ]);
  expect(intervalMs).toBe(60_000);
  expect(statements[0]).toContain("INSERT OR IGNORE");
  tick?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ran).toEqual(["wggesucht", "immoscout"]);

  due = [];
  scheduler.stop();
  expect(cleared).toBe(true);
});

test("disabled scheduler does not seed sync state or create an interval", () => {
  let touched = false;
  const scheduler = startCacheSyncScheduler({
    prepare() {
      touched = true;
      throw new Error("must not touch database when disabled");
    },
  }, async () => { throw new Error("must not run when disabled"); }, { enabled: false });
  scheduler.stop();
  expect(touched).toBe(false);
});

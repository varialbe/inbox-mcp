import { expect, test } from "vitest";

import { AccountService } from "../src/accounts";
import { notifyEndedSessions, TELEGRAM_COOLDOWN_MS } from "../src/notify/telegram";
import { seal } from "../src/vault";
import { fakeJwt, memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";

const SECRET = "t".repeat(40);
const TG_ENV = { TELEGRAM_BOT_TOKEN: "123456:fake-bot-token", TELEGRAM_CHAT_ID: "987654321" };

test("notifyEndedSessions sends short German message with login link and throttles per platform for 6 hours", async () => {
  const storage = memoryStorage();
  const clock = { at: 10_000_000_000 };
  const { fetcher, calls } = scriptedFetch(() => ({ status: 200, json: { ok: true } }));
  let mintCount = 0;
  const mintLoginLink = async () => ({ url: `https://inbox.example.test/login/tok-${++mintCount}` });

  // 1. No ended sessions -> no Telegram message
  expect(await notifyEndedSessions({
    results: { kleinanzeigen: "alive", wggesucht: "failed" },
    storage,
    mintLoginLink,
    env: TG_ENV,
    now: () => clock.at,
    fetcher,
  })).toEqual([]);
  expect(calls).toHaveLength(0);

  // 2. WG-Gesucht ended -> sends German message with link
  expect(await notifyEndedSessions({
    results: { wggesucht: "ended", kleinanzeigen: "alive" },
    storage,
    mintLoginLink,
    env: TG_ENV,
    now: () => clock.at,
    fetcher,
  })).toEqual(["wggesucht"]);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://api.telegram.org/bot123456:fake-bot-token/sendMessage");
  expect(calls[0].body.chat_id).toBe("987654321");
  expect(calls[0].body.text).toContain("WG-Gesucht");
  expect(calls[0].body.text).toContain("https://inbox.example.test/login/tok-1");
  expect(calls[0].body.text).toMatch(/abgelaufen|einloggen/i);

  // 3. 1 hour later: wggesucht still ended -> throttled!
  clock.at += 3600 * 1000;
  expect(await notifyEndedSessions({
    results: { wggesucht: "ended" },
    storage,
    mintLoginLink,
    env: TG_ENV,
    now: () => clock.at,
    fetcher,
  })).toEqual([]);
  expect(calls).toHaveLength(1);

  // 4. Same time: kleinanzeigen also ended -> kleinanzeigen IS notified while wggesucht remains throttled
  expect(await notifyEndedSessions({
    results: { wggesucht: "ended", kleinanzeigen: "ended" },
    storage,
    mintLoginLink,
    env: TG_ENV,
    now: () => clock.at,
    fetcher,
  })).toEqual(["kleinanzeigen"]);
  expect(calls).toHaveLength(2);
  expect(calls[1].body.text).toContain("Kleinanzeigen");
  expect(calls[1].body.text).not.toContain("WG-Gesucht");

  // 5. After 6 hours from first notification -> wggesucht can be notified again
  clock.at = 10_000_000_000 + TELEGRAM_COOLDOWN_MS;
  expect(await notifyEndedSessions({
    results: { wggesucht: "ended" },
    storage,
    mintLoginLink,
    env: TG_ENV,
    now: () => clock.at,
    fetcher,
  })).toEqual(["wggesucht"]);
  expect(calls).toHaveLength(3);
});

test("AccountService.keepAlive triggers throttled Telegram notification when a session has ended", async () => {
  const storage = memoryStorage();
  const expiredKa = { access_token: fakeJwt({ exp: 100 }), user_id: "777", expires_at: 100, cookies: "ekSession=s1" };
  await storage.put("vault:kleinanzeigen", await seal(SECRET, "owner", "kleinanzeigen", expiredKa));
  const clock = { at: 5_000_000_000 };

  const { fetcher, calls } = scriptedFetch((call) => {
    if (call.url.includes("api.telegram.org")) return { status: 200, json: { ok: true } };
    if (call.url.endsWith("/m-access-token.json")) return { status: 401, text: "" };
    return { status: 500 };
  });

  const service = new AccountService({
    storage,
    index: memoryIndex(),
    label: "owner",
    secret: SECRET,
    baseUrl: "https://inbox.example.test",
    fetcher,
    now: () => clock.at,
    telegram: TG_ENV,
  });

  expect(await service.keepAlive()).toEqual({ kleinanzeigen: "ended" });
  const tgCalls = calls.filter((c) => c.url.includes("api.telegram.org"));
  expect(tgCalls).toHaveLength(1);
  expect(tgCalls[0].body.text).toMatch(/https:\/\/inbox\.example\.test\/login\/[A-Za-z0-9_-]{43}/);

  // Immediate second keepAlive is throttled on Telegram
  expect(await service.keepAlive()).toEqual({ kleinanzeigen: "ended" });
  expect(calls.filter((c) => c.url.includes("api.telegram.org"))).toHaveLength(1);
});

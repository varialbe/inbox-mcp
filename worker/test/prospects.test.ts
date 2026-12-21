import { expect, test } from "vitest";
import { CacheStore } from "../src/cache/store";
import { ProspectStore } from "../src/prospects";
import { fakeD1 } from "./helpers/d1";
import type { ConversationDetail } from "../src/accountSites";

const thread = (id: string, adId: string, first: "me" | "them", replied: boolean): ConversationDetail => ({
  site: "kleinanzeigen", id, ad_id: adId, ad_url: null, title: "Helle 2-Zimmer-Wohnung", counterpart: `Person ${id}`,
  messages: [
    { id: `${id}-1`, from_me: first === "me", sender: "x", text: "Hallo, ist die Wohnung noch frei?", sent_at: "2026-12-01T10:00:00Z", kind: "message" },
    ...(replied ? [{ id: `${id}-2`, from_me: first !== "me", sender: "y", text: "Ja", sent_at: "2026-12-01T11:00:00Z", kind: "message" }] : []),
  ],
} as unknown as ConversationDetail);

test("creates one prospect per conversation with role inferred from the first message", async () => {
  const { db } = fakeD1();
  const cache = new CacheStore(db);
  await cache.upsertDetail(thread("c1", "900", "them", false));
  await cache.upsertDetail(thread("c2", "900", "them", true));
  await cache.upsertDetail(thread("c3", "777", "me", false));
  const store = new ProspectStore(db, () => 1_000);
  expect(await store.refreshFromConversations()).toMatchObject({ created: 3 });
  const { prospects, counts, total } = await store.list();
  expect(total).toBe(3);
  const byId = Object.fromEntries(prospects.map((p) => [p.conversation_id, p]));
  expect(byId.c1).toMatchObject({ role: "interessent", stage: "neu", name: "Person c1", listing_ref: "900" });
  // c2: the owner answered the interested person, so it moved on automatically
  expect(byId.c2).toMatchObject({ role: "interessent", stage: "in_kontakt" });
  expect(byId.c3).toMatchObject({ role: "vermieter", stage: "in_kontakt" });
  expect(counts).toEqual({ neu: 1, in_kontakt: 2 });
  // idempotent
  expect(await store.refreshFromConversations()).toMatchObject({ created: 0 });
});

test("stage changes and facts are logged and never overwritten by a refresh", async () => {
  const { db } = fakeD1();
  const cache = new CacheStore(db);
  await cache.upsertDetail(thread("c1", "900", "them", false));
  let now = 1_000;
  const store = new ProspectStore(db, () => now);
  await store.refreshFromConversations();
  const [row] = (await store.list()).prospects;
  now = 2_000;
  await store.update(row.id, { stage: "besichtigung_geplant", reason: "Di 18 Uhr", fields: { phone: "0170 000000", rating: 4 }, note: "Wirkt zuverlässig" });
  await store.refreshFromConversations();
  const after = (await store.get(row.id))!;
  expect(after).toMatchObject({ stage: "besichtigung_geplant", phone: "0170 000000", rating: 4, stage_changed_at: 2_000 });
  expect(after.notes).toContain("Wirkt zuverlässig");
  const history = await store.events(row.id);
  expect(history.map((e) => e.kind).sort()).toEqual(["created", "note", "stage", "update"]);
  expect(history.find((e) => e.kind === "stage")).toMatchObject({ from_stage: "neu", to_stage: "besichtigung_geplant", detail: "Di 18 Uhr", actor: "ai" });
  await expect(store.update(row.id, { stage: "quatsch" as never })).rejects.toThrow(/stage must be/);
  await expect(store.update(row.id, { fields: { rating: 9 } })).rejects.toThrow(/rating/);
  expect((await store.list({ stage: ["besichtigung_geplant"] })).total).toBe(1);
  expect((await store.list({ query: "zuverl" })).total).toBe(1);
});

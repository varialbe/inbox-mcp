import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

import { AccountService } from "../src/accounts";
import { is24RealEstateType, withoutBotTokens } from "../src/accountSites";
import * as immoscout from "../src/immoscout";
import { GeoResult, Listing, ListingCard } from "../src/models";
import { searchQuery } from "../src/query";
import { adRef } from "../src/sites";
import { seal } from "../src/vault";
import { CaptchaRequired, SiteBlocked, SiteError } from "../src/web";
import { memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const json = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const SECRET = "k".repeat(40);

function fakeApi(route: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; method: string; headers: Headers; body: string | null }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: (init.body as string) ?? null });
    return route(String(input), init);
  }) as typeof fetch;
  return { calls, api: immoscout.session({ fetcher, sleep: async () => undefined }) };
}

const memoryCache = () => {
  const entries = new Map<string, string>();
  return { entries, get: async (key: string) => entries.get(key) ?? null, put: async (key: string, value: string) => void entries.set(key, value) };
};

test("search cards carry price, size, rooms and the MieterPlus flag, and skip malformed items", () => {
  const { cards, pages } = immoscout.parseCards(json("immoscout_search.json"));
  expect(pages).toBe(1);
  const parsed = cards.map((c) => ListingCard.parse({ ...c, is_new: true, status: null }));
  expect(parsed.map((c) => c.id)).toEqual(["170000001", "170000002"]);
  expect(parsed[0]).toMatchObject({
    site: "immoscout", url: "https://www.immobilienscout24.de/expose/170000001", price_eur: 1092, size_m2: 50.49, rooms: 2,
    location: "Musterstraße 1, 10407 Berlin, Prenzlauer Berg", contact: null,
  });
  expect(parsed[1]).toMatchObject({ price_eur: 850, size_m2: 35, rooms: 1.5, provider: "privat", contact: "plus_only" });
});

test("search posts the app body with total-rent price, size and rooms ranges and newest first", async () => {
  const { calls, api } = fakeApi(() => new Response(JSON.stringify(json("immoscout_search.json"))));
  const q = searchQuery({ price_max: 900, size_min_m2: 30, rooms_min: 1, furnished: true, lease: "permanent" });
  const found = await immoscout.search(api, "/de/berlin/berlin", q);
  expect(found.cards).toHaveLength(2);
  expect(calls).toHaveLength(1);
  const url = new URL(calls[0].url);
  expect(url.origin + url.pathname).toBe("https://api.mobile.immobilienscout24.de/search/list");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    searchType: "region", realestatetype: "apartmentrent", geocodes: "/de/berlin/berlin", pricetype: "calculatedtotalrent",
    price: "-900.0", livingspace: "30.0-", numberofrooms: "1.0-", sorting: "-firstactivation", exclusioncriteria: "swapflat", pagenumber: "1",
  });
  expect(calls[0].method).toBe("POST");
  expect(JSON.parse(calls[0].body!)).toEqual({ supportedResultListTypes: [], userData: {} });
  expect(calls[0].headers.get("User-Agent")).toBe(immoscout.SEARCH_USER_AGENT);
  expect(found.notes.join(" ")).toMatch(/no furnished filter/);
  expect(found.notes.join(" ")).toMatch(/plus_only/);
  expect(found.notes.join(" ")).toMatch(/lease was ignored/);
});

test("search refuses a malformed geocode without a request and reports blocks", async () => {
  const { calls, api } = fakeApi(() => new Response("{}"));
  for (const geocode of ["/de/berlin/../x", "berlin", "/at/wien/wien", "/de/Berlin"]) {
    await expect(immoscout.search(api, geocode, searchQuery())).rejects.toThrow(SiteError);
  }
  expect(calls).toHaveLength(0);
  const blocked = fakeApi(() => new Response("", { status: 403 }));
  await expect(immoscout.search(blocked.api, "/de/berlin/berlin", searchQuery())).rejects.toThrow(SiteBlocked);
  const challenge = fakeApi(() => new Response("<html><script src=\"https://x.awswaf.com/challenge.js\"></script></html>", { status: 202 }));
  await expect(immoscout.search(challenge.api, "/de/berlin/berlin", searchQuery())).rejects.toThrow(CaptchaRequired);
});

test("an expose maps label-keyed sections to costs, size, furnishing, address and the contact flag", () => {
  const listing = Listing.parse({ ...immoscout.parseExpose(json("immoscout_expose.json"), "170000001"), status: null });
  expect(listing.costs).toMatchObject({
    headline_price_eur: 491, cold_rent_eur: 491, warm_rent_eur: 751, extra_costs_eur: 105, heating_costs_eur: 155, deposit_eur: 1473,
  });
  expect([listing.size_m2, listing.rooms, listing.furnished, listing.available_from]).toEqual([50.49, 2, "furnished", "2027-01-01"]);
  expect(listing.address).toBe("Musterstraße 1, 10407 Prenzlauer Berg, Berlin");
  expect(listing.coordinates).toBe("52.530520,13.429490");
  expect(listing.photos).toHaveLength(2);
  expect(listing.features).toEqual(["Balkon/Terrasse", "Möbliert"]);
  expect(listing.details["Etage"]).toBe("4 von 6");
  expect(listing.description).toContain("Objektbeschreibung:\nRuhige Wohnung");
  expect(listing.seller).toMatchObject({ name: "Beispiel Wohnen GmbH", kind: "commercial" });
  expect(listing.contact).toBe("free");
  expect(listing.unavailable).toBe(false);
});

test("an expose that needs a premium profile or carries the paywall tag is plus_only", () => {
  const body = json("immoscout_expose.json");
  body.contact.premiumProfileRequiredForContacting = "true";
  expect(immoscout.parseExpose(body, "170000001").contact).toBe("plus_only");
  const tagged = json("immoscout_expose.json");
  tagged.sections.push({ type: "PAYWALL_LISTING_TAG" });
  expect(immoscout.parseExpose(tagged, "170000001").contact).toBe("plus_only");
});

test("get_listing fetches the expose with the expose user agent and answers a deleted ad as unavailable", async () => {
  const { calls, api } = fakeApi((url) => (url.endsWith("/170000001") ? new Response(JSON.stringify(json("immoscout_expose.json"))) : new Response("", { status: 404 })));
  expect((await immoscout.listing(api, "170000001")).title).toBe("Helle 2-Zimmer-Wohnung mit Balkon");
  expect(calls[0].url).toBe("https://api.mobile.immobilienscout24.de/expose/170000001");
  expect(calls[0].headers.get("User-Agent")).toBe(immoscout.EXPOSE_USER_AGENT);
  expect((await immoscout.listing(api, "170000009")).unavailable).toBe(true);
  await expect(immoscout.listing(api, "../search")).rejects.toThrow(SiteError);
});

test("expose URLs are recognised only on the expose path and canonicalised", () => {
  expect(adRef("https://www.immobilienscout24.de/expose/170000001?referrer=x#top")).toEqual({
    site: "immoscout", id: "170000001", url: "https://www.immobilienscout24.de/expose/170000001",
  });
  expect(adRef("https://immobilienscout24.de/expose/170000001/")?.id).toBe("170000001");
  for (const url of ["https://www.immobilienscout24.de/Suche/de/berlin/170000001", "http://www.immobilienscout24.de/expose/170000001",
    "https://evil.example/expose/170000001", "https://www.immobilienscout24.de/expose/abc"]) {
    expect(adRef(url)).toBeNull();
  }
});

test("location lookup keeps region geocodes only, validates them and caches the answer", async () => {
  const { calls, api } = fakeApi(() => new Response(JSON.stringify(json("immoscout_geo.json"))));
  const cache = memoryCache();
  const first = await immoscout.findLocations(api, cache, " Berlin ");
  expect(await immoscout.findLocations(api, cache, "berlin")).toEqual(first);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://api.mobile.immobilienscout24.de/geo/autocomplete?nextgen=true&i=Berlin");
  expect(GeoResult.parse({ query: "Berlin", matches: first }).matches.map((m) => m.geocode)).toEqual(["/de/berlin/berlin", "/de/berlin/berlin/charlottenburg-charlottenburg"]);
  await expect(immoscout.findLocations(api, cache, "a/b")).rejects.toThrow(SiteError);
});

test("German numbers and dates parse as printed", () => {
  expect(immoscout.germanNumber("1472,88  €")).toBe(1472.88);
  expect(immoscout.germanNumber("1.091,50 €")).toBe(1091.5);
  expect(immoscout.germanNumber("1.200 €")).toBe(1200);
  expect(immoscout.germanNumber("2 Zi.")).toBe(2);
  expect(immoscout.germanDate("01.12.2026")).toBe("2026-12-01");
  expect(immoscout.germanDate("sofort")).toBe("sofort");
});

async function connected(answers: Parameters<typeof scriptedFetch>[0]) {
  const storage = memoryStorage();
  await storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", {
    cookies: "SSO=web-secret; aws-waf-token=bot; IS24VisitId=v", sso_cookies: "SSO=sso-secret", user_id: "", saved_at: "2026-12-02T00:00:00.000Z",
  }));
  const { fetcher, calls } = scriptedFetch(answers);
  return { storage, calls, service: new AccountService({ storage, index: memoryIndex(), label: "me", secret: SECRET, fetcher, now: () => 1_800_000_000_000 }) };
}

test("the ImmoScout24 inbox and a thread are read with the website cookies minus the bot token", async () => {
  const { service, calls } = await connected((call) => (call.url.includes("/conversations/") ? { json: json("immoscout_thread.json") } : { json: json("immoscout_inbox.json") }));
  const inbox = await service.listConversations("immoscout", 1, 25);
  expect(inbox.unread_total).toBe(1);
  expect(inbox.conversations[0]).toMatchObject({
    site: "immoscout", id: "abc-123", ad_id: "170000001", ad_url: "https://www.immobilienscout24.de/expose/170000001",
    counterpart: "Frau Beispiel", unread: true, title: "Musterstraße 1, 10407 Berlin | 750 €, 50 m², 2 Zi.",
  });
  expect(inbox.conversations[1]).toMatchObject({ ad_id: null, unread: false });
  const thread = await service.getConversation("immoscout", "abc-123");
  expect(thread.title).toBe("Helle 2-Zimmer-Wohnung mit Balkon");
  expect(thread.messages.map((m) => [m.from_me, m.sender, m.kind])).toEqual([[true, "me", "TEXT"], [false, "Frau Beispiel", "TEXT auto_reply"]]);
  expect(calls.map((c) => c.url)).toEqual([
    "https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations?limit=25",
    "https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations/abc-123",
    // once per session: the own ssoId, to recognise conversations about the owner's own listings
    "https://sso.immobilienscout24.de/sso/me",
  ]);
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  expect(calls.slice(0, 2).every((c) => c.headers.Cookie === "SSO=web-secret; IS24VisitId=v")).toBe(true);
  await expect(service.getConversation("immoscout", "../x")).rejects.toThrow(/not an ImmoScout24 conversation id/);
});

test("a reply goes through the website route with the cookies and the form token from a preceding read", async () => {
  const { service, calls, storage } = await connected((call) => call.method === "GET"
    ? { json: json("immoscout_inbox.json"), headers: { "x-xsrf-communication-mgr-token": "form-token" } }
    : { status: 201, json: { id: "m1" } });
  const sent = await service.reply("immoscout", "abc-123", "Guten Tag", true);
  expect(sent).toMatchObject({ sent: true, site: "immoscout", conversation_id: "abc-123", text: "Guten Tag" });
  expect(calls.map((c) => [c.method, c.url])).toEqual([
    ["GET", "https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations?limit=1"],
    ["POST", "https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations/abc-123/messages?type=CONVERSATION"],
  ]);
  expect(calls[1].headers["x-xsrf-communication-mgr-token"]).toBe("form-token");
  expect(calls[1].headers.Cookie).toBe("SSO=web-secret; IS24VisitId=v");
  expect(calls[1].body).toEqual({ message: "Guten Tag" });
  await expect(service.contact("immoscout", "170000001", "Hallo", true, {})).rejects.toThrow(/needs the one-time app sign-in/);
  expect([...storage.data.keys()].filter((k) => k.startsWith("sent:"))).toHaveLength(1);
  expect((await service.status() as any).sites.immoscout).toMatchObject({ connected: true, messaging: "read and send", renewal: "website_cookies" });
});

test("a reply is not sent when ImmoScout24 hands out no form token", async () => {
  const { service, calls } = await connected(() => ({ json: json("immoscout_inbox.json") }));
  await expect(service.reply("immoscout", "abc-123", "Hallo", true)).rejects.toThrow(/Nothing was sent.*form token/);
  expect(calls.every((c) => c.method === "GET")).toBe(true);
});

test("with only an app token, a reply posts to the mobile messenger API", async () => {
  const storage = memoryStorage();
  await storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", {
    cookies: "", sso_cookies: "", user_id: "",
    access_token: "app-access", refresh_token: "app-refresh", expires_at: 1_900_000_000, saved_at: "2026-12-02T00:00:00.000Z",
  }));
  const { fetcher, calls } = scriptedFetch(() => ({ status: 201, json: { messages: [{ id: "m1" }] } }));
  const service = new AccountService({ storage, index: memoryIndex(), label: "me", secret: SECRET, fetcher, now: () => 1_800_000_000_000 });
  await service.reply("immoscout", "abc-123", "Guten Tag", true);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://www.immobilienscout24.de/nachrichten-manager/api/mobile/v1/seeker/conversations/abc-123/messages?type=CONVERSATION");
  expect(calls[0].headers.Authorization).toBe("Bearer app-access");
  expect(calls[0].body).toEqual({ sendMail: true, text: "Guten Tag", uploadIds: [] });
  expect((await service.status() as any).sites.immoscout).toMatchObject({ messaging: "read and send", renewal: "app_token" });
});

test("a first contact posts the expose contact body to the mobile API with the app token and identity", async () => {
  const storage = memoryStorage();
  await storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", {
    cookies: "", sso_cookies: "", user_id: "",
    access_token: "app-access", refresh_token: "app-refresh", expires_at: 1_900_000_000, saved_at: "2026-12-02T00:00:00.000Z",
  }));
  const { fetcher, calls } = scriptedFetch((call) => {
    if (call.url.endsWith("/account/v2.0/user/me")) return { json: { ssoId: "sso-9", email: "me@example.com" } };
    if (call.url.endsWith("/searcher/me/userprofile")) return { json: { personalInformation: { firstname: "Alwin", lastname: "Paul", salutation: "MALE" } } };
    if (call.url.endsWith("/expose/170000001")) return { json: { header: { id: "170000001", realEstateType: "houserent" } } };
    return { status: 201, json: { confirmationScreen: "DEFAULT", id: "conv-1" } };
  });
  const service = new AccountService({ storage, index: memoryIndex(), label: "me", secret: SECRET, fetcher, now: () => 1_800_000_000_000 });
  const sent = await service.contact("immoscout", "https://www.immobilienscout24.de/expose/170000001", "Guten Tag", true, {});
  expect(sent).toMatchObject({ sent: true, site: "immoscout", ad_id: "170000001", conversation_id: "conv-1", text: "Guten Tag" });
  const post = calls.find((c) => c.method === "POST")!;
  expect(post.url).toBe("https://api.mobile.immobilienscout24.de/expose/170000001/contact");
  expect(post.headers.Authorization).toBe("Bearer app-access");
  expect(post.headers["User-Agent"]).toBe("ImmoScout24_1583_34_._");
  const body = post.body as any;
  expect(body).toMatchObject({ ssoId: "sso-9", realEstateType: "HouseRent", doNotSend: false, supportedScreens: ["recommendations", "saveSearch", "registration", "valuation", "tenantNetwork", "plus"], entitlements: [], isTenantNetworkListing: false });
  expect(body["expose.contactForm"]).toMatchObject({
    firstname: "Alwin", lastname: "Paul", salutation: "MALE", emailAddress: "me@example.com",
    message: "Guten Tag", privacyPolicyAccepted: true, sendProfile: false, phoneNumber: null, income: null,
  });
  expect(Object.keys(body["expose.contactForm"])).toHaveLength(42);
});

test("the contact request names the ad's type as the app does and falls back to a flat for rent", () => {
  expect(is24RealEstateType({ header: { realEstateType: "apartmentrent" } })).toBe("ApartmentRent");
  expect(is24RealEstateType({ header: { realEstateType: "FLATSHAREROOM" } })).toBe("FlatShareRoom");
  expect(is24RealEstateType({ header: { realEstateType: "castle" } })).toBe("ApartmentRent");
  expect(is24RealEstateType(undefined)).toBe("ApartmentRent");
});

test("a first contact answered with an empty 200 is reported as outcome unknown, not as sent", async () => {
  const storage = memoryStorage();
  await storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", {
    cookies: "", sso_cookies: "", user_id: "",
    access_token: "app-access", refresh_token: "app-refresh", expires_at: 1_900_000_000, saved_at: "2026-12-02T00:00:00.000Z",
  }));
  const { fetcher } = scriptedFetch((call) => {
    if (call.url.endsWith("/account/v2.0/user/me")) return { json: { ssoId: 9, email: "me@example.com" } };
    if (call.method === "GET") return { status: 404, json: {} };
    return { status: 200, text: "" };
  });
  const service = new AccountService({ storage, index: memoryIndex(), label: "me", secret: SECRET, fetcher, now: () => 1_800_000_000_000 });
  await expect(service.contact("immoscout", "170000001", "Guten Tag", true, {})).rejects.toThrow(/Outcome unknown: immobilienscout24 answered without a contact confirmation/);
});

async function contactAfter500(inbox: unknown) {
  const storage = memoryStorage();
  await storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", {
    cookies: "SSO=1", sso_cookies: "", user_id: "",
    access_token: "app-access", refresh_token: "app-refresh", expires_at: 1_900_000_000, saved_at: "2026-12-02T00:00:00.000Z",
  }));
  const { fetcher } = scriptedFetch((call) => {
    if (call.url.endsWith("/account/v2.0/user/me")) return { json: { ssoId: 9, email: "me@example.com" } };
    if (call.url.includes("/nachrichten-manager/api/seeker/conversations")) return { json: inbox };
    if (call.method === "GET") return { status: 404, json: {} };
    return { status: 500, json: { error: "Cannot read properties of undefined (reading 'toLowerCase')" } };
  });
  return new AccountService({ storage, index: memoryIndex(), label: "me", secret: SECRET, fetcher, now: () => 1_800_000_000_000 });
}

test("a first contact answered with 500 counts as sent when the inbox shows the new conversation for that ad", async () => {
  const service = await contactAfter500({ conversations: [{ conversationId: "conv-7", referenceId: "170000001", lastUpdateDateTime: "2027-01-15T08:00:02.000Z" }] });
  expect(await service.contact("immoscout", "170000001", "Guten Tag", true, {})).toMatchObject({ sent: true, conversation_id: "conv-7" });
});

test("a first contact answered with 500 stays outcome unknown when the inbox has no fresh conversation for that ad", async () => {
  const service = await contactAfter500({ conversations: [{ conversationId: "old", referenceId: "170000001", lastUpdateDateTime: "2026-11-01T08:00:00.000Z" }] });
  await expect(service.contact("immoscout", "170000001", "Guten Tag", true, {})).rejects.toThrow(/Outcome unknown/);
});

test("a first contact without an app token tells the user to do the one-time app sign-in", async () => {
  const { service } = await connected(() => ({ json: {} }));
  await expect(service.contact("immoscout", "170000001", "Hallo", true, {})).rejects.toThrow(/needs the one-time app sign-in/);
});

test("an expired ImmoScout24 session reports ended in keepalive and asks to connect again", async () => {
  const { service } = await connected(() => ({ status: 401, json: { status: 401 } }));
  expect(await service.keepAlive()).toEqual({ immoscout: "ended" });
  await expect(service.listConversations("immoscout", 1, 5)).rejects.toThrow(/session has expired/);
});

test("bot-protection cookies are stripped and the rest kept in order", () => {
  expect(withoutBotTokens("a=1; aws-waf-token=x; reese84=y; b=2; datadome=z; _abck=q")).toBe("a=1; b=2");
});

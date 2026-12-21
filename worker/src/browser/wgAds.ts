import { chromium, type Browser, type Page } from "playwright-core";
import { isPlatformUrl } from "./contract";
import { pacePlatformNavigation } from "./limiter";
import type { OwnAdChanges, WgAdEditor } from "../accounts";
import { SiteError } from "../web";

/**
 * Edits the owner's WG-Gesucht offers through the logged-in login Chrome.
 *
 * The edit page builds its payload with AdFormManipulation.multipleFormsToJSON() and sends it with
 * PUT /api/offers/{offer_id}/users/{user_id} (services.offers.updateOfferByOfferId). We let the page
 * build that payload from the stored offer, change only the requested keys and send it with the
 * page's own service, which also handles the csrf token and token renewal. Afterwards the edit page
 * is loaded again and every key is compared with what was sent.
 */

const BASE = "https://www.wg-gesucht.de";
const OFFER_ID = /^\d{5,12}$/;
const editUrl = (offerId: string) => `${BASE}/angebot-bearbeiten.html?action=update_offer&offer_id=${offerId}`;

export const WG_TEXT_FIELDS = ["freetext_property_description", "freetext_area_description", "freetext_flatshare", "freetext_other"] as const;
export const WG_NUMBER_FIELDS = [
  "rent_costs", "utility_costs", "bond_costs", "equipment_costs", "other_costs", "property_size", "flatshare_property_size",
  "public_transport_in_minutes", "flatmates_aged_from", "flatmates_aged_to", "searching_for_age_from", "searching_for_age_to",
] as const;
export const WG_DATE_FIELDS = ["available_from", "available_to"] as const;
export const WG_EDITABLE_FIELDS = ["ad_title", ...WG_TEXT_FIELDS, ...WG_NUMBER_FIELDS, ...WG_DATE_FIELDS] as const;

/** Keys that legitimately change between two reads of the edit page. */
const VOLATILE = new Set(["csrf_token"]);

type Payload = Record<string, string>;

/** Turns the requested changes into payload keys. Throws before anything is sent when a value is invalid. */
export function wgPatch(changes: OwnAdChanges): Payload {
  const patch: Payload = {};
  const fields: Record<string, string> = { ...(changes.fields ?? {}) };
  if (changes.title !== undefined) fields.ad_title = changes.title;
  if (changes.description !== undefined) fields.freetext_property_description = changes.description;
  if (changes.price !== undefined) fields.rent_costs = String(changes.price);
  if (changes.price_type !== undefined || changes.attributes !== undefined) {
    throw new SiteError("Nothing was changed. WG-Gesucht has no price type or attributes; use fields (rent_costs, utility_costs, …).");
  }
  for (const [key, raw] of Object.entries(fields)) {
    const value = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
    if (key === "ad_title") {
      if (value.length < 10 || value.length > 100) throw new SiteError("Nothing was changed. The WG-Gesucht title needs 10 to 100 characters.");
      patch.ad_title = value.replace(/\s+/g, " ");
    } else if ((WG_TEXT_FIELDS as readonly string[]).includes(key)) {
      if (value.length > 5000) throw new SiteError(`Nothing was changed. ${key} is longer than 5000 characters.`);
      patch[key] = value;
    } else if ((WG_NUMBER_FIELDS as readonly string[]).includes(key)) {
      if (!/^\d{1,6}$/.test(value)) throw new SiteError(`Nothing was changed. ${key} must be a whole number.`);
      patch[key] = String(Number(value));
    } else if ((WG_DATE_FIELDS as readonly string[]).includes(key)) {
      if (value === "" && key === "available_to") {
        patch.available_to_day = ""; patch.available_to_month = ""; patch.available_to_year = "";
        continue;
      }
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      if (!m || Number.isNaN(Date.parse(value))) throw new SiteError(`Nothing was changed. ${key} must be a date like 2027-01-31${key === "available_to" ? ' or "" for unlimited' : ""}.`);
      patch[`${key}_day`] = m[3]; patch[`${key}_month`] = m[2]; patch[`${key}_year`] = m[1];
    } else {
      throw new SiteError(`Nothing was changed. ${key} cannot be edited here. Editable: ${WG_EDITABLE_FIELDS.join(", ")}.`);
    }
  }
  if (!Object.keys(patch).length) throw new SiteError("Nothing was changed. No change was given.");
  return patch;
}

const date = (data: Payload, prefix: string): string | null =>
  data[`${prefix}_year`] && data[`${prefix}_month`] && data[`${prefix}_day`] ? `${data[`${prefix}_year`]}-${data[`${prefix}_month`]}-${data[`${prefix}_day`]}` : null;

export function wgSummary(offerId: string, data: Payload): Record<string, unknown> {
  return {
    ad_id: offerId, url: `${BASE}/${offerId}.html`, edit_url: editUrl(offerId),
    title: data.ad_title ?? null,
    costs: { rent_costs: data.rent_costs, utility_costs: data.utility_costs, bond_costs: data.bond_costs, equipment_costs: data.equipment_costs, other_costs: data.other_costs },
    available_from: date(data, "available_from"), available_to: date(data, "available_to"),
    property_size: data.property_size, flatshare_property_size: data.flatshare_property_size,
    address: [data.street, data.postcode].filter(Boolean).join(", ") || null,
    texts: Object.fromEntries(WG_TEXT_FIELDS.map((key) => [key, data[key] ?? ""])),
    editable_fields: WG_EDITABLE_FIELDS,
  };
}

/** Compares the payload read after the update with what was sent. */
export function wgVerify(sent: Payload, after: Payload): { missing: string[]; drifted: string[] } {
  const missing: string[] = [];
  const drifted: string[] = [];
  for (const key of new Set([...Object.keys(sent), ...Object.keys(after)])) {
    if (VOLATILE.has(key)) continue;
    if ((sent[key] ?? "") !== (after[key] ?? "")) drifted.push(key);
  }
  return { missing, drifted };
}

export interface WgEditorOptions {
  cdpUrl?: string;
  isBusy?: () => Promise<boolean> | boolean;
  connect?: (url: string) => Promise<Pick<Browser, "contexts" | "close">>;
}

export function createWgAdEditor(options: WgEditorOptions = {}): WgAdEditor {
  const connect = options.connect ?? ((url: string) => chromium.connectOverCDP(url));

  async function withPage<T>(url: string, work: (page: Page) => Promise<T>): Promise<T> {
    if (await options.isBusy?.()) throw new SiteError("The login browser is in use for a sign-in right now. Try again in a few minutes.");
    const browser = await connect(options.cdpUrl || "http://browser-internal:9222");
    let page: Page | null = null;
    try {
      const context = browser.contexts()[0];
      if (!context) throw new SiteError("The login browser has no open context.");
      page = await context.newPage();
      const current = page;
      await current.route("**/*", (route) => {
        const request = route.request();
        if (request.isNavigationRequest() && request.frame() === current.mainFrame() && !isPlatformUrl(request.url())) return route.abort();
        return route.continue();
      });
      current.on("download", (download) => { void download.cancel().catch(() => undefined); });
      await pacePlatformNavigation(url);
      await current.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await current.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => undefined);
      if (!current.url().startsWith(BASE) || new URL(current.url()).pathname === "/") {
        throw new SiteError("WG-Gesucht shows the start page instead: the login browser is signed out. Sign in again with create_login_link.");
      }
      return await work(current);
    } finally {
      await page?.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
    }
  }

  async function payload(page: Page): Promise<{ data: Payload; offerId: string }> {
    const result = await page.evaluate(() => {
      const w = globalThis as any;
      const form = w.offer_form;
      if (!form?.state || !w.AdFormManipulation?.multipleFormsToJSON) return null;
      const raw = w.AdFormManipulation.multipleFormsToJSON(form.state.form_blocks, form.getExtraFormData());
      return { raw: typeof raw === "string" ? raw : JSON.stringify(raw), offerId: String(form.state.offer_id ?? "") };
    });
    if (!result) throw new SiteError("The WG-Gesucht edit page did not load its form. The page may have changed.");
    const parsed = JSON.parse(result.raw) as Record<string, unknown>;
    const data = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, value === null || value === undefined ? "" : String(value)]));
    return { data, offerId: result.offerId };
  }

  async function readOffer(offerId: string): Promise<Payload> {
    if (!OFFER_ID.test(offerId)) throw new SiteError("A WG-Gesucht offer id is the number in the ad's URL.");
    return withPage(editUrl(offerId), async (page) => {
      const { data, offerId: found } = await payload(page);
      if (found !== offerId) throw new SiteError(`Offer ${offerId} is not one of the connected account's own offers.`);
      return data;
    });
  }

  return {
    async list() {
      return withPage(`${BASE}/meine-anzeigen.html`, async (page) => {
        const ids = await page.$$eval("a[href*='angebot-bearbeiten.html']", (links) =>
          links.map((link) => new URL((link as any).href).searchParams.get("offer_id") ?? "").filter(Boolean));
        const unique = [...new Set(ids)].filter((id) => OFFER_ID.test(id)).slice(0, 20);
        const rows: Record<string, unknown>[] = [];
        for (const id of unique) {
          try {
            const data = await readOffer(id);
            rows.push({ ad_id: id, url: `${BASE}/${id}.html`, title: data.ad_title, rent_costs: data.rent_costs, available_from: date(data, "available_from"), available_to: date(data, "available_to") });
          } catch (error) {
            rows.push({ ad_id: id, url: `${BASE}/${id}.html`, error: error instanceof Error ? error.message : "unreadable" });
          }
        }
        return rows;
      });
    },

    async read(offerId) {
      return wgSummary(offerId, await readOffer(offerId));
    },

    async edit(offerId, changes) {
      const patch = wgPatch(changes);
      if (!OFFER_ID.test(offerId)) throw new SiteError("Nothing was changed. A WG-Gesucht offer id is the number in the ad's URL.");
      const outcome = await withPage(editUrl(offerId), async (page) => {
        const { data: before, offerId: found } = await payload(page);
        if (found !== offerId) throw new SiteError(`Nothing was changed. Offer ${offerId} is not one of the connected account's own offers.`);
        const changedKeys = Object.keys(patch).filter((key) => (before[key] ?? "") !== patch[key]);
        if (!changedKeys.length) return { changed: false as const, before };
        for (const key of Object.keys(patch)) {
          if (!(key in before)) throw new SiteError(`Nothing was changed. The offer form has no field ${key}.`);
        }
        const sent: Payload = { ...before, ...patch };
        const answer = await page.evaluate(async ({ id, body }) => {
          const w = globalThis as any;
          return await new Promise<{ ok: boolean; status: number; detail: string }>((resolve) => {
            w.services.offers.updateOfferByOfferId(id, w.offer_form.state.user_id, body)
              .done(() => resolve({ ok: true, status: 200, detail: "" }))
              .fail((xhr: any) => resolve({
                ok: false, status: Number(xhr?.status ?? 0),
                detail: JSON.stringify(xhr?.responseJSON?.detail ?? xhr?.responseText ?? "").slice(0, 600),
              }));
          });
        }, { id: offerId, body: JSON.stringify(sent) });
        if (!answer.ok) {
          const limit = /Edit\/activate ad limit/i.test(answer.detail) ? " WG-Gesucht's limit for edits has been reached; try again later." : "";
          throw new SiteError(`Nothing was changed. WG-Gesucht refused the update (HTTP ${answer.status}): ${answer.detail}${limit}`);
        }
        return { changed: true as const, before, sent, changedKeys };
      });
      if (!outcome.changed) return { ok: true, changed: false, ad: wgSummary(offerId, outcome.before) };
      let after: Payload;
      try {
        after = await readOffer(offerId);
      } catch (error) {
        throw new SiteError(`WG-Gesucht accepted the update, but reading the offer afterwards failed (${error instanceof Error ? error.message : "unknown"}). Check it on wg-gesucht.de before trying again.`);
      }
      const { drifted } = wgVerify(outcome.sent, after);
      if (drifted.length) {
        throw new SiteError(`WG-Gesucht accepted the update, but these fields read differently than sent: ${drifted.join(", ")}. Check the offer on wg-gesucht.de now.`);
      }
      return { ok: true, changed: true, changed_fields: outcome.changedKeys, before: wgSummary(offerId, outcome.before), after: wgSummary(offerId, after) };
    },
  };
}

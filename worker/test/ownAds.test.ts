import { expect, test } from "vitest";
import { applyChanges, type AdParts } from "../src/kaEdit";
import { parseOwnAdList } from "../src/accountSites";
import { wgPatch, wgVerify } from "../src/browser/wgAds";

const parts: AdParts = {
  title: "Wii Zubehör Paket", description: "Alles da", contactName: "", imprint: "", posterType: "PRIVATE", adType: "OFFERED",
  categoryId: "279", locationIds: ["1"], pictures: [[{ rel: "XL", href: "https://img.kleinanzeigen.de/x" }]],
  attributes: [{ name: "konsolen.art", values: ["nintendo"] }, { name: "konsolen.versand", values: ["ja"] }], shippingIds: [], buyNow: false,
};

test("applyChanges only marks what really changes", () => {
  const same = applyChanges(parts, { title: "Wii Zubehör Paket" });
  expect(same.expected).toEqual([]);
  const next = applyChanges(parts, { title: "Wii Zubehör Paket komplett", description: "Neu\r\nZeile 2", attributes: { "konsolen.versand": "nein", "konsolen.art": null, "konsolen.color": "white" } });
  expect(next.expected.sort()).toEqual(["attributes", "description", "title"]);
  expect(next.parts.description).toBe("Neu\nZeile 2");
  expect(next.parts.attributes).toEqual([{ name: "konsolen.versand", values: ["nein"] }, { name: "konsolen.color", values: ["white"] }]);
  expect(parts.attributes).toHaveLength(2); // input untouched
  expect(() => applyChanges(parts, { title: "kurz" })).toThrow(/10 to 65/);
  expect(() => applyChanges(parts, { attributes: { "bad name!": "x" } })).toThrow(/attribute name/);
});

test("parses the own-ad list of the app API", () => {
  const body = { "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}ads": { value: { ad: [
    { id: "3506537368", title: { value: "Wii" }, price: { amount: { value: 45 }, "price-type": { value: "PLEASE_CONTACT" } }, "ad-status": { value: "ACTIVE" }, pictures: { picture: [{}, {}] } },
    { id: "bad" },
  ] } } };
  expect(parseOwnAdList(body)).toEqual([expect.objectContaining({ ad_id: "3506537368", title: "Wii", price: 45, price_type: "PLEASE_CONTACT", status: "ACTIVE", photos: 2 })]);
  expect(parseOwnAdList({})).toEqual([]);
});

test("wgPatch maps friendly changes to form keys and validates", () => {
  expect(wgPatch({ price: 700, fields: { utility_costs: "50", available_from: "2027-02-01", available_to: "" } })).toEqual({
    rent_costs: "700", utility_costs: "50", available_from_day: "01", available_from_month: "02", available_from_year: "2027",
    available_to_day: "", available_to_month: "", available_to_year: "",
  });
  expect(wgPatch({ description: " Hallo\r\nWelt " })).toEqual({ freetext_property_description: "Hallo\nWelt" });
  expect(() => wgPatch({ fields: { rent_costs: "7,5" } })).toThrow(/whole number/);
  expect(() => wgPatch({ fields: { street: "x" } })).toThrow(/cannot be edited/);
  expect(() => wgPatch({ fields: { available_from: "01.02.2027" } })).toThrow(/date like/);
  expect(() => wgPatch({ price_type: "NEGOTIABLE" })).toThrow(/no price type/);
  expect(() => wgPatch({})).toThrow(/No change/);
});

test("wgVerify ignores the csrf token and reports any other drift", () => {
  expect(wgVerify({ a: "1", csrf_token: "x" }, { a: "1", csrf_token: "y" }).drifted).toEqual([]);
  expect(wgVerify({ a: "1", b: "2" }, { a: "1", b: "3", c: "4" }).drifted).toEqual(["b", "c"]);
});

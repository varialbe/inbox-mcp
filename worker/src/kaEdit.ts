import { visible } from "./textutil";
import { SiteError } from "./web";

export const AD_KEY = "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}ad";
export const PRICE_TYPES = ["SPECIFIED_AMOUNT", "NEGOTIABLE", "FIXED"] as const;
export type PriceTypeInput = (typeof PRICE_TYPES)[number];
export type PriceType = "SPECIFIED_AMOUNT" | "NEGOTIABLE";
export const MAX_PRICE_EUR = 1_000_000;
export const KA_AD_CONTENT_TYPE = "application/json; charset=utf-8";

const NO_AMOUNT_TYPES = new Set(["PLEASE_CONTACT", "GIVE_AWAY"]);

type Json = Record<string, unknown>;

export interface PriceEdit {
  old_price: number | null;
  old_price_type: string | null;
  new_price: number | null;
  price_type: string | null;
  changed: boolean;
}

export interface PictureLink {
  rel: string;
  href: string;
}

export interface AdParts {
  title: string;
  description: string;
  contactName: string;
  imprint: string;
  posterType: string;
  adType: string;
  categoryId: string;
  locationIds: string[];
  pictures: PictureLink[][];
  attributes: Attribute[];
  shippingIds: string[];
  buyNow: boolean;
}

export interface Attribute {
  name: string;
  values: string[];
}

export interface OwnAd {
  parts: AdParts | null;
  price: number | null;
  priceType: string | null;
  content: Record<string, string>;
}

interface Read<T> {
  value: T;
  complete: boolean;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const many = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

function raw(node: unknown): string {
  let current = node;
  for (let depth = 0; depth < 4 && isObject(current) && "value" in current; depth++) current = current.value;
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean" ? String(current) : "";
}

const scalar = (node: unknown): string => raw(node).trim();

const plainText = (node: unknown): string => raw(node).replace(/<br\s*\/?>/gi, "\n");

const DIGITS = /^\d{1,12}$/;
const SHIPPING_ID = /^[A-Za-z0-9_.-]{1,60}$/;
const POSTER_TYPES = new Set(["PRIVATE", "COMMERCIAL"]);
const AD_TYPES = new Set(["OFFERED", "WANTED"]);

export const isPriceTypeInput = (value: unknown): value is PriceTypeInput => PRICE_TYPES.some((type) => type === value);

export const normalizePriceType = (value: PriceTypeInput): PriceType => (value === "NEGOTIABLE" ? "NEGOTIABLE" : "SPECIFIED_AMOUNT");

function hasContent(node: unknown, depth = 0): boolean {
  if (node === undefined || node === null) return false;
  if (depth > 8) return true;
  if (typeof node === "string") return node.trim() !== "";
  if (Array.isArray(node)) return node.some((item) => hasContent(item, depth + 1));
  if (isObject(node)) return Object.values(node).some((item) => hasContent(item, depth + 1));
  return true;
}

function unwrapTo(node: unknown, key: string): unknown {
  let current = node;
  for (let depth = 0; depth < 4 && isObject(current) && !(key in current) && "value" in current; depth++) current = current.value;
  return current;
}

function listOf(node: unknown): unknown[] {
  let current = node;
  for (let depth = 0; depth < 4 && isObject(current) && "value" in current; depth++) {
    if (Array.isArray(current.value)) return current.value;
    if (!isObject(current.value)) break;
    current = current.value;
  }
  return many(node);
}

function entriesUnder(node: unknown, key: string): unknown[] | null {
  const holder = unwrapTo(node, key);
  if (Array.isArray(holder)) return holder;
  if (!isObject(holder) || !(key in holder)) return null;
  if (Object.entries(holder).some(([name, value]) => name !== key && hasContent(value))) return null;
  return listOf(holder[key]);
}

const extraContent = (node: Json, allowed: string[]): boolean => Object.entries(node).some(([name, value]) => !allowed.includes(name) && hasContent(value));

function textOf(node: unknown, read: (node: unknown) => string): Read<string> {
  const value = read(node);
  return { value, complete: value.trim() !== "" || !hasContent(node) };
}

function choiceOf(node: unknown, allowed: Set<string>): string | null {
  const value = scalar(node);
  return allowed.has(value) ? value : null;
}

function categoryOf(node: unknown): string {
  const holder = unwrapTo(node, "id");
  return isObject(holder) ? scalar(holder.id) : "";
}

function pictureLinks(node: unknown): Read<PictureLink[][]> {
  if (!hasContent(node)) return { value: [], complete: true };
  const pictures = entriesUnder(node, "picture");
  if (!pictures) return { value: [], complete: false };
  let complete = true;
  const value = pictures.filter((picture) => picture !== null && picture !== undefined).map((picture) => {
    const holder = unwrapTo(picture, "link");
    const links = isObject(holder) && "link" in holder ? listOf(holder.link) : [];
    const read = links.filter((link) => hasContent(link)).map((link) => {
      const inner = unwrapTo(link, "href");
      return isObject(inner) ? { rel: scalar(inner.rel), href: scalar(inner.href) } : { rel: "", href: "" };
    });
    if (!read.length || read.some((link) => link.href === "")) complete = false;
    return read.filter((link) => link.href !== "");
  });
  return { value, complete };
}

function locationList(node: unknown): Read<string[]> {
  if (!hasContent(node)) return { value: [], complete: true };
  const holder = unwrapTo(node, "location");
  const listed = isObject(holder) && "location" in holder ? listOf(holder.location) : many(holder);
  let complete = true;
  const value: string[] = [];
  for (const location of listed) {
    if (!hasContent(location)) continue;
    const inner = unwrapTo(location, "id");
    const id = isObject(inner) ? scalar(inner.id) : "";
    if (DIGITS.test(id)) value.push(id);
    else complete = false;
  }
  return { value, complete };
}

function attributeList(node: unknown): Read<Attribute[]> {
  if (!hasContent(node)) return { value: [], complete: true };
  const items = entriesUnder(node, "attribute");
  if (!items) return { value: [], complete: false };
  let complete = true;
  const value: Attribute[] = [];
  for (const item of items) {
    if (!hasContent(item)) continue;
    const name = isObject(item) ? scalar(item.name) : "";
    if (!name || !isObject(item)) {
      complete = false;
      continue;
    }
    const entries = listOf(item.value).filter((entry) => hasContent(entry));
    const values = entries.map(raw).filter((entry) => entry.trim() !== "");
    if (values.length !== entries.length) complete = false;
    if (values.length) value.push({ name, values });
  }
  return { value, complete };
}

function shippingList(node: unknown): Read<string[]> {
  if (!hasContent(node)) return { value: [], complete: true };
  const options = entriesUnder(node, "shipping-option");
  if (!options) return { value: [], complete: false };
  let complete = true;
  const value: string[] = [];
  for (const option of options) {
    if (!hasContent(option)) continue;
    const inner = unwrapTo(option, "id");
    if (isObject(inner) && extraContent(inner, ["id"])) complete = false;
    const id = isObject(inner) ? scalar(inner.id) : scalar(inner);
    if (SHIPPING_ID.test(id)) value.push(id);
    else complete = false;
  }
  return { value, complete };
}

function buyNowOf(node: unknown): Read<boolean> {
  if (!hasContent(node)) return { value: false, complete: true };
  const inner = unwrapTo(node, "selected");
  if (isObject(inner) && extraContent(inner, ["selected"])) return { value: false, complete: false };
  const text = scalar(isObject(inner) ? inner.selected : inner).toLowerCase();
  return text === "true" || text === "false" ? { value: text === "true", complete: true } : { value: false, complete: false };
}

function readParts(ad: Json) {
  return {
    title: textOf(ad.title, raw),
    description: textOf(ad.description, plainText),
    contactName: textOf(ad["contact-name"], raw),
    imprint: textOf(ad.imprint, plainText),
    posterType: choiceOf(ad["poster-type"], POSTER_TYPES),
    adType: choiceOf(ad["ad-type"], AD_TYPES),
    categoryId: categoryOf(ad.category),
    locations: locationList(ad.locations),
    pictures: pictureLinks(ad.pictures),
    attributes: attributeList(ad.attributes),
    shipping: shippingList(ad["shipping-options"]),
    buyNow: buyNowOf(ad["buy-now"]),
    media: hasContent(ad.medias),
    phone: hasContent(ad.phone) || hasContent(ad["phone-number"]),
  };
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

const xmlSafe = (text: string): string => text.replace(LONE_SURROGATE, "").replace(INVALID_XML, "");

const marked = <T>(read: Read<T>, value: unknown = read.value): string => JSON.stringify(read.complete ? value : { unreadable: value });

function contentOf(ad: Json): Record<string, string> {
  const parts = readParts(ad);
  const text = (read: Read<string>) => marked(read, xmlSafe(read.value).trim());
  return {
    title: text(parts.title),
    description: text(parts.description),
    "contact name": text(parts.contactName),
    imprint: text(parts.imprint),
    "poster type": JSON.stringify(parts.posterType ?? scalar(ad["poster-type"])),
    "ad type": JSON.stringify(parts.adType ?? scalar(ad["ad-type"])),
    category: JSON.stringify(parts.categoryId),
    locations: marked(parts.locations, [...parts.locations.value].sort()),
    attributes: marked(parts.attributes, parts.attributes.value.map((item) => [item.name, [...item.values].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))),
    "shipping options": marked(parts.shipping, [...parts.shipping.value].sort()),
    "buy-now": marked(parts.buyNow),
    pictures: marked(parts.pictures, parts.pictures.value.map((links) => links.map((link) => link.href))),
    media: JSON.stringify(parts.media),
    phone: JSON.stringify(parts.phone),
  };
}

export function changedParts(before: OwnAd, after: OwnAd): string[] {
  const names = new Set([...Object.keys(before.content), ...Object.keys(after.content)]);
  return [...names].filter((name) => before.content[name] !== after.content[name]);
}

function wholeAd(ad: Json): AdParts {
  const parts = readParts(ad);
  const missing = [
    parts.title.value.trim() ? "" : "title",
    parts.description.value.trim() ? "" : "description",
    DIGITS.test(parts.categoryId) ? "" : "category id",
    parts.locations.value.length ? "" : "location id",
    parts.pictures.value.length && parts.pictures.complete ? "" : "picture links",
    parts.posterType || hasContent(ad["poster-type"]) ? "" : "poster type",
    parts.adType || hasContent(ad["ad-type"]) ? "" : "ad type",
  ].filter(Boolean);
  const unreadable = [
    parts.contactName.complete ? "" : "contact name",
    parts.imprint.complete ? "" : "imprint",
    parts.posterType || !hasContent(ad["poster-type"]) ? "" : "poster type",
    parts.adType || !hasContent(ad["ad-type"]) ? "" : "ad type",
    parts.locations.complete || !parts.locations.value.length ? "" : "locations",
    parts.attributes.complete ? "" : "attributes",
    parts.shipping.complete ? "" : "shipping options",
    parts.buyNow.complete ? "" : "buy-now setting",
  ].filter(Boolean);
  const kept = [parts.media ? "media" : "", parts.phone ? "a phone number" : ""].filter(Boolean);
  const reasons = [
    missing.length ? `without its ${missing.join(", ")}` : "",
    unreadable.length ? `with its ${unreadable.join(", ")} in a shape edit_ad cannot read completely` : "",
    kept.length ? `with ${kept.join(" and ")}, which edit_ad cannot send back and the update would delete` : "",
  ].filter(Boolean);
  if (reasons.length) throw new SiteError(`Kleinanzeigen returned the ad ${reasons.join(" and ")}, so it cannot be sent back whole.`);
  return {
    title: parts.title.value, description: parts.description.value,
    contactName: parts.contactName.value, imprint: parts.imprint.value,
    posterType: parts.posterType!, adType: parts.adType!,
    categoryId: parts.categoryId, locationIds: parts.locations.value, pictures: parts.pictures.value,
    attributes: parts.attributes.value, shippingIds: parts.shipping.value, buyNow: parts.buyNow.value,
  };
}

function priceOf(ad: Json): { price: number | null; priceType: string | null } {
  const block = isObject(ad.price) ? ad.price : {};
  const amount = scalar(block.amount);
  const parsed = amount === "" ? NaN : Number(amount);
  const priceType = visible(scalar(block["price-type"])).trim().slice(0, 40) || null;
  return { price: Number.isFinite(parsed) ? parsed : null, priceType };
}

function adValue(body: unknown): Json | null {
  const holder = isObject(body) ? body[AD_KEY] : null;
  return isObject(holder) && isObject(holder.value) ? holder.value : null;
}

export function readOwnAd(body: unknown, adId: string, userId: string, requireWhole = true): OwnAd {
  const ad = adValue(body);
  if (!ad) throw new SiteError("Kleinanzeigen did not return the ad in the expected shape.");
  if (String(ad.id ?? "") !== adId) throw new SiteError(`Kleinanzeigen answered with a different ad than ${adId}.`);
  if (!userId || scalar(ad["user-id"]) !== userId) {
    throw new SiteError(`Ad ${adId} is not confirmed as an ad of the connected Kleinanzeigen account.`);
  }
  return { parts: requireWhole ? wholeAd(ad) : null, ...priceOf(ad), content: contentOf(ad) };
}

export function targetPriceType(current: OwnAd, wanted: PriceTypeInput | undefined): PriceType {
  if (wanted) return normalizePriceType(wanted);
  if (current.priceType === "SPECIFIED_AMOUNT" || current.priceType === "NEGOTIABLE") return current.priceType;
  if (current.priceType && NO_AMOUNT_TYPES.has(current.priceType)) return "SPECIFIED_AMOUNT";
  throw new SiteError(`The ad's price type is ${current.priceType ?? "not readable"}; pass price_type SPECIFIED_AMOUNT (fixed price) or NEGOTIABLE (VB) to set a price on it.`);
}

function xml(text: string, attribute = false): string {
  const escaped = xmlSafe(text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;").replace(/\r/g, "&#13;");
  return attribute ? escaped.replace(/\n/g, "&#10;").replace(/\t/g, "&#9;") : escaped;
}

const NAMESPACES = [
  ["types", "types"], ["cat", "category"], ["ad", "ad"], ["loc", "location"], ["attr", "attribute"],
  ["pic", "picture"], ["medias", "media"], ["shipping", "shipping"], ["payment", "payment"],
].map(([prefix, schema]) => `xmlns:${prefix}="http://www.ebayclassifiedsgroup.com/schema/${schema}/v1"`).join(" ");

export function buildAdXml(parts: AdParts, email: string, price: number, priceType: PriceType | "PLEASE_CONTACT"): string {
  const optional = (tag: string, value: string) => (value.trim() ? `<ad:${tag}>${xml(value)}</ad:${tag}>` : "");
  const pictures = parts.pictures
    .map((links) => `<pic:picture>${links.map((link) => `<pic:link rel="${xml(link.rel, true)}" href="${xml(link.href, true)}" />`).join("")}</pic:picture>`)
    .join("");
  const attributes = parts.attributes
    .map((item) => `<attr:attribute name="${xml(item.name, true)}">${item.values.map((value) => `<attr:value>${xml(value)}</attr:value>`).join("")}</attr:attribute>`)
    .join("");
  const shipping = parts.shippingIds.length
    ? `<shipping:shipping-options>${parts.shippingIds.map((id) => `<shipping:shipping-option id="${xml(id, true)}" />`).join("")}</shipping:shipping-options>`
    : "<shipping:shipping-options />";
  return "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>"
    + `<ad:ad ${NAMESPACES} locale="en_US" id="0">`
    + `<ad:title>${xml(parts.title)}</ad:title>`
    + `<ad:description>${xml(parts.description)}</ad:description>`
    + optional("contact-name", parts.contactName)
    + optional("imprint", parts.imprint)
    + `<ad:email>${xml(email)}</ad:email>`
    + `<ad:poster-type><ad:value>${xml(parts.posterType)}</ad:value></ad:poster-type>`
    + `<ad:ad-type><ad:value>${xml(parts.adType)}</ad:value></ad:ad-type>`
    + `<cat:category id="${xml(parts.categoryId, true)}" />`
    + `<loc:locations>${parts.locationIds.map((id) => `<loc:location id="${xml(id, true)}" />`).join("")}</loc:locations>`
    + "<ad:ad-address />"
    + `<ad:price><types:price-type><types:value>${priceType}</types:value></types:price-type><types:amount>${price}</types:amount></ad:price>`
    + "<medias:medias />"
    + `<pic:pictures>${pictures}</pic:pictures>`
    + `<attr:attributes>${attributes}</attr:attributes>`
    + shipping
    + `<payment:buy-now selected="${parts.buyNow}" />`
    + "</ad:ad>";
}

const PRICE_BLOCK_CHARS = 2000;

function shapeOf(node: unknown, depth = 0): unknown {
  if (node === null || node === undefined) return null;
  if (Array.isArray(node)) return depth > 5 ? "array" : [...node.slice(0, 3).map((item) => shapeOf(item, depth + 1)), `x${node.length}`];
  if (isObject(node)) {
    return depth > 5 ? "object" : Object.fromEntries(Object.entries(node).slice(0, 40).map(([name, item]) => [name.slice(0, 60), shapeOf(item, depth + 1)]));
  }
  return typeof node === "string" && node.trim() === "" ? "string:empty" : typeof node;
}

export function ownAdReport(body: unknown, adId: string, userId: string): Record<string, unknown> {
  const ad = adValue(body);
  if (!ad) return { readable: false, body_keys: isObject(body) ? Object.keys(body).map((key) => key.slice(0, 80)).slice(0, 40) : [] };
  const parts = readParts(ad);
  const priceText = JSON.stringify(ad.price ?? null);
  let refusal: string | null = null;
  try {
    targetPriceType(readOwnAd(body, adId, userId), undefined);
  } catch (error) {
    refusal = error instanceof SiteError ? error.message : "The ad could not be read.";
  }
  return {
    readable: true,
    same_ad: String(ad.id ?? "") === adId,
    owner_matches: Boolean(userId) && scalar(ad["user-id"]) === userId,
    ad_keys: Object.keys(ad).map((key) => key.slice(0, 60)).sort().slice(0, 80),
    price_block: priceText.length <= PRICE_BLOCK_CHARS ? ad.price ?? null : `${priceText.slice(0, PRICE_BLOCK_CHARS)}…`,
    ...(({ price, priceType }) => ({ price_parsed: price, price_type_parsed: priceType }))(priceOf(ad)),
    picture_count: parts.pictures.value.length,
    first_picture_rels: (parts.pictures.value[0] ?? []).map((link) => link.rel.slice(0, 40)),
    category_id: DIGITS.test(parts.categoryId) ? parts.categoryId : null,
    location_ids: parts.locations.value,
    attribute_names: parts.attributes.value.map((item) => item.name.slice(0, 80)),
    poster_type_parsed: parts.posterType,
    ad_type_parsed: parts.adType,
    shipping_ids: parts.shipping.complete ? parts.shipping.value : null,
    buy_now_parsed: parts.buyNow.complete ? parts.buyNow.value : null,
    has_media: parts.media,
    has_phone: parts.phone,
    shapes: Object.fromEntries(["locations", "ad-address", "shipping-options", "buy-now", "medias", "phone", "phone-number", "poster-type", "ad-type"]
      .map((key) => [key, shapeOf(ad[key])])),
    refusal,
  };
}


/** What the owner may change on a Kleinanzeigen ad. Unset fields stay as they are. */
export interface AdChanges {
  title?: string;
  description?: string;
  price?: number;
  priceType?: PriceTypeInput;
  /** Attribute values by name; null removes the attribute. */
  attributes?: Record<string, string | null>;
}

export const MAX_TITLE = 65;
export const MAX_DESCRIPTION = 4000;

/** Applies the changes to the parts read from the ad and names the content keys expected to differ afterwards. */
export function applyChanges(parts: AdParts, changes: AdChanges): { parts: AdParts; expected: string[] } {
  const next: AdParts = { ...parts, attributes: parts.attributes.map((item) => ({ ...item, values: [...item.values] })) };
  const expected: string[] = [];
  if (changes.title !== undefined) {
    const title = xmlSafe(visible(changes.title)).replace(/\s+/g, " ").trim();
    if (title.length < 10 || title.length > MAX_TITLE) throw new SiteError(`Nothing was changed. A Kleinanzeigen title has 10 to ${MAX_TITLE} characters.`);
    if (title !== parts.title.trim()) { next.title = title; expected.push("title"); }
  }
  if (changes.description !== undefined) {
    const description = xmlSafe(visible(changes.description)).replace(/\r\n?/g, "\n").trim();
    if (description.length < 10 || description.length > MAX_DESCRIPTION) throw new SiteError(`Nothing was changed. A description has 10 to ${MAX_DESCRIPTION} characters.`);
    if (description !== parts.description.trim()) { next.description = description; expected.push("description"); }
  }
  for (const [name, value] of Object.entries(changes.attributes ?? {})) {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) throw new SiteError(`Nothing was changed. ${name} is not an attribute name.`);
    const index = next.attributes.findIndex((item) => item.name === name);
    if (value === null) {
      if (index >= 0) { next.attributes.splice(index, 1); expected.push("attributes"); }
      continue;
    }
    const clean = xmlSafe(visible(String(value))).trim().slice(0, 200);
    if (!clean) throw new SiteError(`Nothing was changed. Pass null to remove ${name}.`);
    if (index >= 0) {
      if (next.attributes[index].values.length !== 1 || next.attributes[index].values[0] !== clean) { next.attributes[index].values = [clean]; expected.push("attributes"); }
    } else {
      next.attributes.push({ name, values: [clean] });
      expected.push("attributes");
    }
  }
  return { parts: next, expected: [...new Set(expected)] };
}

/** A readable summary of an own ad for the model and the owner. */
export function ownAdSummary(own: OwnAd, adId: string): Record<string, unknown> {
  const parts = own.parts;
  return {
    ad_id: adId, url: `https://www.kleinanzeigen.de/s-anzeige/${adId}`,
    title: parts?.title ?? null, description: parts?.description ?? null,
    price: own.price, price_type: own.priceType,
    price_label: own.priceType === "PLEASE_CONTACT" || own.priceType === "NEGOTIABLE" ? (own.price ? `${own.price} € VB` : "VB") : own.priceType === "SPECIFIED_AMOUNT" ? `${own.price} € Festpreis` : own.priceType,
    category_id: parts?.categoryId ?? null, attributes: Object.fromEntries((parts?.attributes ?? []).map((item) => [item.name, item.values.join(", ")])),
    photos: parts?.pictures.length ?? null,
  };
}

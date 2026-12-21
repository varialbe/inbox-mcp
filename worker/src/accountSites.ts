import {
  AD_KEY, applyChanges, buildAdXml, changedParts, KA_AD_CONTENT_TYPE, MAX_PRICE_EUR, ownAdReport, ownAdSummary, readOwnAd, targetPriceType,
  type AdChanges, type AdParts, type OwnAd, type PictureLink, type PriceType,
} from "./kaEdit";
import { MAX_AD_PHOTOS, MAX_PHOTO_BYTES, photoForm, uploadedLinks } from "./kaCreate";
import { DEFAULT_APP_VERSION } from "./kaApi";
import { dropElements, unescape, visible } from "./textutil";
import { SiteBlocked, SiteError } from "./web";

export type Fetcher = typeof fetch;
export type Json = Record<string, unknown>;

export const WG_HOST = "www.wg-gesucht.de";
export const WG_BASE = `https://${WG_HOST}`;
export const WG_API = `${WG_BASE}/api`;
export const WG_APP_VERSION = "2.0.41";
export const WG_APP_USER_AGENT = `WG-Gesucht-Android/${WG_APP_VERSION} (build 5084; okhttp/4.12.0)`;
export const WG_APP_CLIENT_ID = "wg_mobile_app";
export const WG_WEB_CLIENT_ID = "wg_desktop_website";
export const WG_PAGE_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
// Requests that carry website cookies must use the exact User-Agent of the browser the owner signed in with:
// WG-Gesucht ends a session when the same cookies arrive from a different browser/OS. The login browser's
// UA is read over CDP at startup and on every harvest (see src/login/userAgent.ts).
let pageUserAgentValue = WG_PAGE_USER_AGENT;
export function setPageUserAgent(userAgent: string | undefined | null): boolean {
  if (!userAgent || !/^Mozilla\/5\.0 [\x20-\x7e]{10,400}$/.test(userAgent) || /Headless/i.test(userAgent)) return false;
  pageUserAgentValue = userAgent;
  return true;
}
export function pageUserAgent(): string {
  return pageUserAgentValue;
}
export const WG_CLIENT_IDS = [WG_WEB_CLIENT_ID, WG_APP_CLIENT_ID] as const;
export const IS24_HOST = "www.immobilienscout24.de";
export const IS24_SSO_HOST = "sso.immobilienscout24.de";
export const IS24_APP_CLIENT = "is24-android-de";
export const IS24_TOKEN = "https://login.immobilienscout24.de/oauth2/aus1227au6oBg6hGH417/v1/token";
export const IS24_SCOPE = "openid profile offline_access";
export const IS24_MSG_API = `https://${IS24_HOST}/nachrichten-manager/api/mobile/v1`;
export const IS24_MOBILE_API = "https://api.mobile.immobilienscout24.de";
export const IS24_APP_USER_AGENT = "ImmoScout24_1583_34_._";
export const IS24_DEFAULT_REAL_ESTATE_TYPE = "ApartmentRent";
const IS24_REAL_ESTATE_TYPES = [
  "ApartmentBuy", "ApartmentRent", "AssistedLiving", "CompulsoryAuction", "FlatShareRoom", "GarageBuy", "GarageRent",
  "Gastronomy", "HouseBuy", "HouseRent", "HouseType", "Industry", "Investment", "LivingBuySite", "LivingRentSite", "Office",
  "SeniorCare", "ShortTermAccommodation", "SpecialPurpose", "Store", "TradeSite",
] as const;
const IS24_SUPPORTED_SCREENS = ["recommendations", "saveSearch", "registration", "valuation", "tenantNetwork", "plus"] as const;
const IS24_DELIVERY_SLACK_MS = 60_000;
const IS24_SAFE_HEADERS = ["content-type", "content-length", "server", "via", "x-cache", "x-amzn-waf-action", "x-amzn-errortype", "location"];
const IS24_CONTACT_FORM_FIELDS = [
  "address", "applicationPackageCompleted", "buyReason", "commercialPurposes", "commercialUsage", "company",
  "depositGuaranteeAccepted", "emailAddress", "employmentRelationship", "employmentStatus", "entOfApartment",
  "firstname", "forCommercialPurposes", "hasPets", "hasPreapproval", "homeOwner", "income", "incomeAmount",
  "insolvencyProcess", "lastname", "letterOfComfort", "liabilityInsurance", "lotAvailable", "message", "moveInDate",
  "moveOutDate", "numberOfAdults", "numberOfKids", "numberOfPersons", "numberOfRequiredWorkingPlaces", "ownCapital",
  "petsInHousehold", "phoneNumber", "plannedInvestment", "privacyPolicyAccepted", "profileImageUrl", "profileType",
  "rentArrears", "salutation", "schufaInformationProvided", "sendProfile", "smoker",
] as const;

export interface Is24State {
  cookies: string;
  sso_cookies: string;
  user_id: string;
  saved_at?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number | null;
  /** The account's own ssoId, to tell conversations about the owner's own listings apart. */
  sso_id?: string;
}

export interface Is24Tokens {
  access_token: string;
  refresh_token?: string;
  expires_at: number | null;
}

interface Is24ContactIdentity {
  ssoId: string | null;
  email: string | null;
  firstname: string | null;
  lastname: string | null;
  salutation: string | null;
}

const BOT_TOKEN_COOKIES = /^(aws-waf-token|reese84|datadome|incap_ses_\w*|visid_incap_\w*|_abck|bm_\w+|ak_bmsc)$/i;

export const withoutBotTokens = (header: string): string =>
  header.split(/;\s*/).filter((pair) => pair && !BOT_TOKEN_COOKIES.test(pair.split("=")[0].trim())).join("; ");

export const KA_HOST = "www.kleinanzeigen.de";
export const KA_BASE = `https://${KA_HOST}`;
const KA_PAGE_HOPS = 3;
export const KA_GATEWAY = "https://gateway.kleinanzeigen.de";
export const KA_APP_API = "https://api.kleinanzeigen.de";
export const KA_APP_BASIC = `Basic ${btoa("android:TaR60pEttY")}`;
export const MAX_MESSAGE_CHARS = 5000;
export const MAX_TOKEN_CHARS = 8192;
const MAX_ITEMS = 200;
const MAX_BODY_CHARS = 3 * 1024 * 1024;
const MAX_CONTACT_FIELDS = 40;
const TIMEOUT_MS = 30_000;
const EXPIRY_MARGIN_SECONDS = 60;
export const KEEPALIVE_RENEW_SECONDS = 35 * 60;
const KA_ID = /^[A-Za-z0-9:_.-]{1,120}$/;
const WG_ID = /^\d{1,20}$/;
const AD_ID = /^\d{6,12}$/;
const EMAIL = /^[^\s,=@]{1,64}@[^\s,=@]{1,190}$/;

export const LOGIN_HINT = "Call account_login for this site and open the returned link yourself.";

export class TransportFailure extends SiteError {}
export class Unauthorized extends SiteError {}
export class NotLoggedIn extends SiteError {}
export class ServerFailure extends SiteError {}
export class MethodRejected extends SiteError {}
export class NotAttempted extends SiteError {}

export async function beforeSend<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof TransportFailure || error instanceof ServerFailure) throw new NotAttempted(error.message);
    throw error;
  }
}

export interface Reply {
  status: number;
  contentType: string;
  server: string;
  text: string;
  json: unknown;
  headers: Headers;
  setCookies: string[];
}

export class RawBody {
  constructor(readonly content: string | Uint8Array, readonly contentType: string) {}
}

export class EditUnverified extends SiteError {}

export async function exchange(fetcher: Fetcher, method: string, url: string, headers: Record<string, string>, payload?: unknown, allowWrite = false): Promise<Reply> {
  const init: RequestInit & { allowWrite?: boolean } = { method, headers: { ...headers }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (allowWrite) init.allowWrite = true;
  if (payload instanceof RawBody) {
    (init.headers as Record<string, string>)["Content-Type"] = payload.contentType;
    init.body = payload.content as BodyInit;
  } else if (typeof FormData !== "undefined" && payload instanceof FormData) {
    init.body = payload; // fetch adds the multipart boundary itself
  } else if (payload !== undefined) {
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }
  let response: Response;
  let text: string;
  try {
    response = await fetcher(url, init);
    text = await response.text();
  } catch {
    throw new TransportFailure("Network failure while talking to the site.");
  }
  if (text.length > MAX_BODY_CHARS) throw new SiteError("The answer is larger than this server reads.");
  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  return {
    status: response.status, contentType: response.headers.get("content-type") ?? "", server: response.headers.get("server") ?? "", text, json,
    headers: response.headers, setCookies,
  };
}

const COOKIE_PAIR = /^\s*([A-Za-z0-9!#$%&'*+.^_`|~-]+)=([\x21-\x7e]*?)\s*(?:;|$)/;

export function mergeCookies(header: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at > 0) jar.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  for (const line of setCookies) {
    const pair = COOKIE_PAIR.exec(line);
    if (!pair) continue;
    const expired = /max-age=0\b/i.test(line) || /expires=[^;]*19[0-6]\d/i.test(line) || pair[2] === "";
    if (expired) jar.delete(pair[1]);
    else jar.set(pair[1], pair[2].replace(/^"|"$/g, ""));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

const BLOCK_WORDS = /captcha|access denied|akamai|cloudflare|bot/i;

export function interpret(reply: Reply, label: string): unknown {
  if (reply.status >= 300 && reply.status < 400) {
    throw new SiteBlocked(`${label} answered with a redirect, which means a bot check or a changed endpoint. Do not retry.`);
  }
  if (reply.status === 401) throw new Unauthorized(`${label} rejected the session.`);
  if (reply.json === undefined && reply.text.trim() && (reply.status === 403 || BLOCK_WORDS.test(reply.text.slice(0, 20000)))) {
    throw new SiteBlocked(`${label} answered with a block or captcha page instead of JSON. Do not retry; this server never bypasses it.`);
  }
  if (reply.status === 429) throw new SiteError(`${label} is rate limiting this server. Wait before trying again.`);
  if (reply.status >= 500) throw new ServerFailure(`${label} answered with status ${reply.status}.`);
  if (reply.status === 405) throw new MethodRejected(`${label} refused the request with status 405${errorHint(reply.json)}.`);
  if (reply.status >= 400) throw new SiteError(`${label} refused the request with status ${reply.status}${errorHint(reply.json)}.`);
  return reply.json;
}

function errorHint(json: unknown): string {
  if (!isObject(json)) return "";
  const text = clean(pick(json, ["message", "error", "error_description", "title"]), 160);
  return text ? `: ${text}` : "";
}

export const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function firstString(source: unknown, keys: string[]): string | null {
  if (!isObject(source)) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}


export function clean(value: unknown, limit = 20000): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return visible(String(value)).trim().slice(0, limit);
}

export function pick(item: Json, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function checkText(text: string): string {
  const cleaned = visible(text).trim();
  if (!cleaned) throw new SiteError("The message is empty.");
  if (cleaned.length > MAX_MESSAGE_CHARS) throw new SiteError(`The message is longer than ${MAX_MESSAGE_CHARS} characters.`);
  return cleaned;
}

export function tokenText(value: unknown, name: string): string {
  const text = (typeof value === "string" ? value.trim() : "").replace(/^Bearer\s+/i, "").trim();
  if (!text) throw new SiteError(`${name} is missing.`);
  if (text.length > MAX_TOKEN_CHARS || /[^\x21-\x7e]/.test(text)) throw new SiteError(`${name} does not look like a token.`);
  return text;
}

export function jwtClaims(access: string): Json {
  const parts = access.split(".");
  if (parts.length !== 3) return {};
  try {
    const body = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const found = JSON.parse(atob(body + "=".repeat((4 - (body.length % 4)) % 4)));
    return isObject(found) ? found : {};
  } catch {
    return {};
  }
}

const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject).slice(0, MAX_ITEMS) : []);
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null);

export interface ConversationHead {
  site: "kleinanzeigen" | "wggesucht" | "immoscout";
  id: string;
  ad_id: string | null;
  ad_url: string | null;
  title: string;
  counterpart: string;
  last_message: string;
  last_message_at: string | null;
  unread: boolean | null;
  unread_count: number | null;
}

export interface Message {
  id: string;
  from_me: boolean | null;
  sender: string;
  text: string;
  sent_at: string | null;
  kind: string;
  attachments?: unknown[];
}

export interface ConversationList {
  conversations: ConversationHead[];
  unread_total: number | null;
}

export interface ConversationDetail {
  site: "kleinanzeigen" | "wggesucht" | "immoscout";
  id: string;
  ad_id: string | null;
  ad_url: string | null;
  title: string;
  counterpart: string;
  messages: Message[];
  /** Set when the conversation is about the owner's own listing (the other side is a prospective tenant). */
  own_listing?: boolean;
}

export interface Persist<S> {
  (state: S): Promise<void>;
}

export interface Io {
  fetcher: Fetcher;
  now: () => number;
}

export interface WgState {
  access_token: string;
  refresh_token: string;
  dev_ref_no: string;
  user_id: string;
  client_id: string;
  cookies?: string;
  saved_at?: string;
}

export interface KaState {
  access_token?: string;
  cookies?: string;
  refresh_token?: string;
  user_id: string;
  email?: string;
  expires_at?: number | null;
  auth_mode?: "bearer" | "belen";
  saved_at?: string;
}

export interface OutgoingFile {
  bytes: Uint8Array;
  mime: string;
  filename: string;
}

/** Kleinanzeigen's messenger only takes pictures. */
export const KA_ATTACHMENT_MIMES = ["image/jpeg", "image/png"] as const;
export const IS24_ATTACHMENT_MIMES = ["application/pdf", "image/jpeg", "image/png", "image/gif", "image/webp",
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"] as const;
export const MAX_OUTGOING_FILES = 5;

export function isIs24UploadUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443")
    && /\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/.test(url.hostname) && url.searchParams.has("X-Amz-Signature");
}

export interface Account<S> {
  readonly state: S;
  conversations(page: number, limit: number): Promise<ConversationList>;
  conversation(id: string): Promise<ConversationDetail>;
  reply(id: string, text: string): Promise<void>;
  /** Reply with files. Sites that cannot send files leave it out. */
  replyWithFiles?(id: string, text: string, files: OutgoingFile[]): Promise<void>;
  contact(adId: string, text: string, fields: Record<string, string>): Promise<string | null>;
  keepAlive(): Promise<void>;
  logout(): Promise<void>;
}

const WG_LIST_ITEM = /<div[^>]*class=["'][^"']*\bpanel-body\b[^"']*["'][^>]*>/gi;
const WG_SEGMENT = /class=["'][^"']*\blast_message_selector\b/gi;
const WG_THREAD_END = /\bsend_message|\bmessage_input_wrapper|<script\b|<form\b/i;

function attribute(tag: string, name: string): string {
  const m = new RegExp(`\\s${name}=["']([^"']*)["']`, "i").exec(tag);
  return m ? m[1] : "";
}

function htmlText(html: string, limit: number): string {
  const text = unescape(dropElements(html, ["script", "style"]).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
  return clean(text.split("\n").map((line) => line.replace(/[ \t\r\f\v]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n"), limit);
}

function inner(html: string, classPattern: string, tail = "</div>"): string {
  const open = new RegExp(`<([a-z0-9]+)[^>]*class=["'][^"']*\\b${classPattern}\\b[^"']*["'][^>]*>`, "i").exec(html);
  if (!open) return "";
  const from = open.index + open[0].length;
  const end = html.indexOf(tail === "</div>" ? `</${open[1].toLowerCase()}>` : tail, from);
  return end < 0 ? "" : html.slice(from, end);
}

export function parseWgConversationsPage(html: string): ConversationList {
  const body = html.slice(0, MAX_BODY_CHARS);
  const heads: { at: number; tag: string }[] = [];
  for (const m of body.matchAll(WG_LIST_ITEM)) if (/data-conversation_id=/.test(m[0])) heads.push({ at: m.index, tag: m[0] });
  const found: ConversationHead[] = [];
  for (const [index, head] of heads.slice(0, MAX_ITEMS).entries()) {
    const block = body.slice(head.at, heads[index + 1]?.at ?? head.at + 20000);
    const titleBlock = inner(block, "conversations_list_ad_title");
    found.push({
      site: "wggesucht", id: attribute(head.tag, "data-conversation_id"), ad_id: null, ad_url: null,
      title: htmlText(/<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(titleBlock)?.[1] ?? titleBlock, 300),
      counterpart: htmlText(inner(block, "list_item_public_name", "</span>"), 200),
      last_message: htmlText(inner(block, "latest_message", "</a>"), 500),
      last_message_at: htmlText(inner(block, "latest_message_timestamp_list"), 40) || null,
      unread: /\bconversation_unread\b/.test(head.tag), unread_count: null,
    });
  }
  const conversations = found.filter((c) => WG_ID.test(c.id));
  return { conversations, unread_total: conversations.filter((c) => c.unread).length };
}

const WG_ATTACHMENT_TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", txt: "text/plain",
};

/**
 * WG-Gesucht renders each attachment as
 * <div class="download_attachment_conversation ..." data-file_id=".." data-conversation_id=".."><a href="/conversation-attachments.html?conversation_id=..&file_id=..">name</a>
 * and serves the file at that URL with the website session (captured on the live site).
 */
export function wgAttachmentsIn(segment: string, conversationId: string): Array<{ id: string; url: string; fileName: string; mimeType: string }> {
  const found: Array<{ id: string; url: string; fileName: string; mimeType: string }> = [];
  for (const match of segment.matchAll(/<div[^>]*class=["'][^"']*\bdownload_attachment_conversation\b[^"']*["'][^>]*>([\s\S]{0,1500}?)<\/a>/gi)) {
    const fileId = attribute(match[0], "data-file_id");
    const convId = attribute(match[0], "data-conversation_id") || conversationId;
    if (!/^\d{1,20}$/.test(fileId) || !/^\d{1,20}$/.test(convId) || found.some((f) => f.id === fileId)) continue;
    const fileName = htmlText(/<a[^>]*>([\s\S]*)$/i.exec(match[1])?.[1] ?? "", 200) || "Anhang";
    const extension = /\.([a-z0-9]{1,5})$/i.exec(fileName)?.[1]?.toLowerCase() ?? "";
    found.push({
      id: fileId, fileName, mimeType: WG_ATTACHMENT_TYPES[extension] ?? "application/octet-stream",
      url: `${WG_BASE}/conversation-attachments.html?conversation_id=${convId}&file_id=${fileId}`,
    });
    if (found.length >= 30) break;
  }
  return found;
}

export function parseWgConversationPage(html: string, id: string, ownUserId: string): ConversationDetail {
  const body = html.slice(0, MAX_BODY_CHARS);
  const card = inner(body, "conversation_ad_card", "conversation_ad_card_rating") || inner(body, "conversation_ad_card", "last_message_selector");
  const adId = /href=["'][^"']*?\.(\d{6,12})\.html["']/.exec(card)?.[1] ?? null;
  const counterpart = htmlText(/<div[^>]*class=["']ml10["'][^>]*>\s*<b>([\s\S]*?)<\/b>/i.exec(card)?.[1] ?? "", 200);
  const starts = [...body.matchAll(WG_SEGMENT)].map((m) => m.index);
  const messages: Message[] = [];
  for (const [index, at] of starts.slice(0, MAX_ITEMS).entries()) {
    let segment = body.slice(at, starts[index + 1] ?? at + 20000);
    if (index === starts.length - 1) {
      const stop = segment.slice(1).search(WG_THREAD_END);
      if (stop >= 0) segment = segment.slice(0, stop + 1);
    }
    const shell = /<div[^>]*class=["']([^"']*\bmessage\b[^"']*)["'][^>]*>/i.exec(segment);
    const content = /<div[^>]*class=["'][^"']*\bmessage_content\b[^"']*["'][^>]*>/i.exec(segment);
    const stamp = htmlText(inner(segment, "latest_message_timestamp"), 40) || null;
    if (!shell || !content) continue;
    const senderId = attribute(content[0], "data-user_id");
    const mine = /\bmy_message\b/.test(shell[1]) || (!!senderId && senderId === ownUserId);
    const attachments = wgAttachmentsIn(segment, id);
    messages.push({
      id: /(\d{1,20})$/.exec(attribute(shell[0], "id"))?.[1] ?? "",
      from_me: mine, sender: mine ? "" : counterpart, text: htmlText(inner(segment, "message_content"), 20000),
      sent_at: stamp, kind: "text", ...(attachments.length ? { attachments } : {}),
    });
  }
  return {
    site: "wggesucht", id, ad_id: adId, ad_url: adId ? `${WG_BASE}/${adId}.html` : null,
    title: htmlText(inner(card, "conversation_ad_card_title", "</span>"), 300), counterpart, messages,
  };
}

export class WgAccount implements Account<WgState> {
  constructor(public state: WgState, private readonly io: Io, private readonly persist: Persist<WgState>) {}

  private headers(): Record<string, string> {
    return {
      Accept: "application/json", "User-Agent": pageUserAgent(), "X-Client-Id": WG_WEB_CLIENT_ID,
      "X-Smp-Client": "WG-Gesucht", "X-User-Id": this.state.user_id, "X-Authorization": `Bearer ${this.state.access_token}`,
      "X-Dev-Ref-No": this.state.dev_ref_no, "X-Requested-With": "XMLHttpRequest", Cookie: this.state.cookies ?? "",
    };
  }

  private async absorb(reply: Reply): Promise<void> {
    if (!reply.setCookies.length || !this.state.cookies) return;
    const merged = mergeCookies(this.state.cookies, reply.setCookies);
    if (merged === this.state.cookies) return;
    this.state = { ...this.state, cookies: merged, saved_at: new Date(this.io.now()).toISOString() };
    await this.persist(this.state);
  }

  private async csrf(): Promise<string> {
    const reply = await exchange(this.io.fetcher, "GET", `${WG_BASE}/nachrichten.html`,
      { Accept: "text/html", "User-Agent": pageUserAgent(), Cookie: this.state.cookies ?? "" });
    if (reply.status === 200) await this.absorb(reply);
    if (reply.status !== 200) throw new NotLoggedIn(`The WG-Gesucht session has expired. ${LOGIN_HINT}`);
    const found = wgCsrfFromPage(reply.text);
    if (!found) throw new SiteError("WG-Gesucht did not hand out a form token, so nothing was sent. Connect the account again.");
    return found;
  }

  private async ajax(method: string, query: string, text: string, extra: Json = {}, allowWrite = false): Promise<unknown> {
    const payload = { user_id: this.state.user_id, csrf_token: await beforeSend(() => this.csrf()), messages: [{ content: text, message_type: "text" }], ...extra };
    try {
      return interpret(await exchange(this.io.fetcher, method, `${WG_BASE}/ajax/conversations.php?${query}`, this.headers(), payload, allowWrite), "WG-Gesucht");
    } catch (error) {
      if (error instanceof Unauthorized) throw new NotLoggedIn(`The WG-Gesucht session has expired. ${LOGIN_HINT}`);
      throw error;
    }
  }

  private thread(id: string): string {
    if (!WG_ID.test(id)) throw new SiteError("A WG-Gesucht conversation id is the numeric id returned by list_conversations.");
    return id;
  }

  private async page(path: string): Promise<string> {
    const reply = await exchange(this.io.fetcher, "GET", `${WG_BASE}/${path}`,
      { Accept: "text/html", "User-Agent": pageUserAgent(), Cookie: this.state.cookies ?? "" });
    if (reply.status === 200) await this.absorb(reply);
    if (reply.status !== 200) {
      if (reply.status === 429) throw new SiteError("WG-Gesucht is rate limiting this server. Wait before trying again.");
      if (reply.status === 403) throw new SiteBlocked("WG-Gesucht answered with a block page. Do not retry; this server never bypasses it.");
      if (reply.status >= 500) throw new ServerFailure(`WG-Gesucht answered with status ${reply.status}.`);
      throw new NotLoggedIn(`The WG-Gesucht session has expired. ${LOGIN_HINT}`);
    }
    if (!/data-csrf_token=|name=["']csrf_token["']/.test(reply.text)) throw new NotLoggedIn(`The WG-Gesucht session has expired. ${LOGIN_HINT}`);
    return reply.text;
  }

  async keepAlive(): Promise<void> {
    await this.page("nachrichten.html");
  }

  async conversations(page: number, limit: number): Promise<ConversationList> {
    const all = parseWgConversationsPage(await this.page("nachrichten.html"));
    return { ...all, conversations: all.conversations.slice((page - 1) * limit, page * limit) };
  }

  async conversation(id: string): Promise<ConversationDetail> {
    const html = await this.page(`nachricht.html?${new URLSearchParams({ "nachrichten-id": this.thread(id) })}`);
    return parseWgConversationPage(html, id, this.state.user_id);
  }

  async reply(id: string, text: string): Promise<void> {
    const thread = await beforeSend(() => this.conversation(this.thread(id)));
    if (!thread.ad_id) throw new SiteError("The conversation does not name its ad, so the reply cannot be addressed. Nothing was sent.");
    const query = new URLSearchParams({ action: "conversations", conversation_id: id, ad_id: thread.ad_id, conversation_ad_type: "0" });
    await this.ajax("PUT", query.toString(), text, {}, true);
  }

  async contact(adId: string, text: string): Promise<string | null> {
    if (!AD_ID.test(adId)) throw new SiteError("The ad has no WG-Gesucht ad id.");
    const body = await this.ajax("POST", "action=conversations", text, { ad_type: "0", ad_id: adId }, true);
    const found = isObject(body) ? clean(body.conversation_id, 20) : "";
    return WG_ID.test(found) ? found : null;
  }

  async logout(): Promise<void> {
    try {
      await exchange(this.io.fetcher, "DELETE", `${WG_API}/sessions/users/${this.state.user_id}`, this.headers());
    } catch {
      return;
    }
  }
}

export interface CookieJar {
  get(name: string): string;
  pickBy(test: (loweredName: string) => boolean): string;
  names: string[];
  header: string;
}

export function cookiesFromExport(text: string, host: string): CookieJar {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SiteError("The file is not valid JSON. Export your cookies again.");
  }
  if (!Array.isArray(data)) throw new SiteError("The file is not a cookie export. It should be a JSON array of cookies.");
  const lower = new Map<string, string>();
  const parts: string[] = [];
  let shaped = false;
  for (const item of data) {
    if (!isObject(item) || typeof item.name !== "string" || typeof item.value !== "string") continue;
    shaped = true;
    const domain = typeof item.domain === "string" ? item.domain.replace(/^\./, "").toLowerCase() : "";
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
    lower.set(item.name.toLowerCase(), item.value);
    if (/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(item.name) && /^[\x21-\x7e]*$/.test(item.value)) parts.push(`${item.name}=${item.value}`);
  }
  if (!shaped) throw new SiteError("The file is not a cookie export. Each entry needs a name and a value.");
  const names: string[] = [];
  for (const item of data) {
    if (isObject(item) && typeof item.name === "string") {
      const domain = typeof item.domain === "string" ? item.domain.replace(/^\./, "").toLowerCase() : "";
      if (!domain || host === domain || host.endsWith(`.${domain}`)) names.push(item.name.slice(0, 60));
    }
  }
  const pickBy = (test: (loweredName: string) => boolean): string => {
    for (const [name, value] of lower) if (test(name)) return value;
    return "";
  };
  return { get: (name) => lower.get(name.toLowerCase()) ?? "", pickBy, names, header: parts.join("; ") };
}

export function wgClaimedUserId(access: string): string {
  const claims = jwtClaims(access);
  for (const key of ["user_id", "userId", "uid", "sub"]) {
    const found = kaUserId(claims[key]);
    if (found) return found;
  }
  return "";
}

export async function kaFetchUserId(io: Io, version: string | undefined, jar: CookieJar): Promise<string> {
  const reply = await exchange(io.fetcher, "GET", `${KA_BASE}/m-mein-profil.json`, { ...kaHeaders(version), Cookie: jar.header });
  if (reply.status === 401 || reply.status === 403) {
    throw new SiteError("The uploaded Kleinanzeigen session is not valid, or has expired. Sign in again and export fresh cookies.");
  }
  const body = interpret(reply, "Kleinanzeigen");
  const id = kaUserId(isObject(body) ? body.userId : null);
  if (!id) throw new SiteError("The Kleinanzeigen profile did not return a user id. Sign in again and export fresh cookies.");
  return id;
}

export function wgUserIdFromPage(html: string): string {
  const body = html.slice(0, MAX_BODY_CHARS);
  for (const pattern of [/\bvar\s+user_id\s*=\s*['"](\d{1,12})['"]/, /\buser_id\b\s*[:=]\s*['"]?(\d{1,12})/, /data-user-id=["'](\d{1,12})["']/, /"userId"\s*:\s*"?(\d{1,12})/]) {
    const m = pattern.exec(body);
    if (m && m[1] !== "0") return m[1];
  }
  return "";
}

export function wgCsrfFromPage(html: string): string {
  const body = html.slice(0, MAX_BODY_CHARS);
  for (const pattern of [/data-csrf_token=["']([A-Za-z0-9_-]{8,200})["']/, /name=["']csrf_token["'][^>]{0,200}value=["']([A-Za-z0-9_-]{8,200})["']/, /value=["']([A-Za-z0-9_-]{8,200})["'][^>]{0,200}name=["']csrf_token["']/]) {
    const m = pattern.exec(body);
    if (m) return m[1];
  }
  return "";
}

export function wgLoginTokenUserId(jar: CookieJar): string {
  const m = /^(\d{1,12})-/.exec(jar.get("login_token"));
  return m && m[1] !== "0" ? m[1] : "";
}

export async function wgSessionFromCookies(io: Io, jar: CookieJar): Promise<WgState> {
  const absent = ["X-Access-Token", "X-Refresh-Token", "X-Dev-Ref-No"].filter((name) => !jar.get(name));
  if (absent.length) {
    throw new SiteError(`The file has no ${absent.join(", ")} cookie${absent.length > 1 ? "s" : ""} for www.wg-gesucht.de. Sign in and export again.`);
  }
  const access = tokenText(jar.get("X-Access-Token"), "X-Access-Token cookie");
  let userId = kaUserId(jar.get("X-User-Id") || jar.pickBy((name) => name.replace(/[^a-z0-9]/g, "") === "userid" || name === "uid")) || wgClaimedUserId(access);
  if (!userId) {
    const reply = await exchange(io.fetcher, "GET", `${WG_BASE}/`,
      { Cookie: jar.header, "User-Agent": pageUserAgent(), Accept: "text/html" });
    if (reply.status === 200) userId = wgUserIdFromPage(reply.text);
    if (!userId) userId = wgLoginTokenUserId(jar);
  }
  if (!userId) {
    const listed = jar.names.length ? jar.names.join(", ") : "none for www.wg-gesucht.de";
    throw new SiteError("The uploaded WG-Gesucht session did not reveal the user id, or it has expired. Sign in again and export "
      + `fresh cookies. Cookies in your file: ${listed}.`);
  }
  return {
    access_token: access, refresh_token: tokenText(jar.get("X-Refresh-Token"), "X-Refresh-Token cookie"),
    dev_ref_no: tokenText(jar.get("X-Dev-Ref-No"), "X-Dev-Ref-No cookie"), user_id: userId, client_id: WG_WEB_CLIENT_ID,
    cookies: jar.header,
  };
}

export function wgStateFromForm(fields: Record<string, string>): WgState {
  const userId = (fields.user_id ?? "").trim();
  if (!/^\d{1,12}$/.test(userId)) throw new SiteError("user_id must be the numeric WG-Gesucht user id.");
  const clientId = (fields.client_id ?? "").trim() || WG_WEB_CLIENT_ID;
  if (!(WG_CLIENT_IDS as readonly string[]).includes(clientId)) throw new SiteError(`client_id must be one of ${WG_CLIENT_IDS.join(", ")}.`);
  return {
    access_token: tokenText(fields.access_token, "access_token"), refresh_token: tokenText(fields.refresh_token, "refresh_token"),
    dev_ref_no: tokenText(fields.dev_ref_no, "dev_ref_no"), user_id: userId, client_id: clientId,
  };
}

export function kaStateFromImport(fields: Record<string, string>): KaState {
  const access = (fields.access_token ?? "").trim() ? tokenText(fields.access_token, "access_token") : "";
  const refresh = (fields.refresh_token ?? "").trim() ? tokenText(fields.refresh_token, "refresh_token") : "";
  if (!access) throw new SiteError("Paste the access token from www.kleinanzeigen.de.");
  const givenId = (fields.user_id ?? "").trim();
  if (givenId && !/^\d{1,20}$/.test(givenId)) throw new SiteError("user_id must be the numeric Kleinanzeigen user id.");
  const userId = givenId || kaClaimedUserId(access);
  if (!userId) throw new SiteError("The access token does not name the user. Add the user id from m-mein-profil.json.");
  const exp = jwtClaims(access).exp;
  const state: KaState = { access_token: access, user_id: userId, expires_at: typeof exp === "number" ? exp : null };
  if (refresh) state.refresh_token = refresh;
  return state;
}

const KA_CONVERSATION_KEYS = new Set([
  "id", "role", "buyerName", "sellerName", "adId", "adTitle", "unread", "unreadMessagesCount", "textShortTrimmed", "receivedDate",
]);

function kaHead(item: Json): Omit<ConversationHead, "last_message" | "last_message_at" | "unread" | "unread_count"> {
  const role = clean(item.role, 20).toLowerCase();
  const counterpart = role === "buyer" ? item.sellerName : role === "seller" ? item.buyerName : item.sellerName ?? item.buyerName;
  const adId = clean(item.adId, 20);
  return {
    site: "kleinanzeigen", id: clean(item.id, 120), ad_id: /^\d+$/.test(adId) ? adId : null,
    ad_url: /^\d+$/.test(adId) ? `${KA_BASE}/s-anzeige/${adId}` : null, title: clean(item.adTitle, 300), counterpart: clean(counterpart, 200),
  };
}

export function parseKaConversations(body: unknown): ConversationList {
  const holder = isObject(body) ? body : {};
  const found = list(holder.conversations).map((item) => ({
    ...kaHead(item), last_message: clean(item.textShortTrimmed, 500), last_message_at: clean(item.receivedDate, 40) || null,
    unread: flag(item.unread), unread_count: count(item.unreadMessagesCount),
  }));
  const meta = isObject(holder._meta) ? holder._meta : {};
  return { conversations: found.filter((c) => KA_ID.test(c.id)), unread_total: count(meta.numUnread ?? holder.numUnread) };
}

export function parseKaConversation(body: unknown, id: string): ConversationDetail {
  const head: Json = isObject(body) ? body : {};
  const messages: Message[] = list(head.messages).map((item) => {
    const direction = clean(item.boundness, 20).toUpperCase();
    return {
      id: clean(item.messageId, 80), from_me: direction === "OUTBOUND" ? true : direction === "INBOUND" ? false : null, sender: "",
      text: clean(item.text ?? item.textShort ?? item.title), sent_at: clean(item.receivedDate, 40) || null,
      kind: clean(item.type, 40).toLowerCase() || "message",
      ...(["attachments","files","documents","uploads"].some((key)=>Array.isArray(item[key])) ? { attachments:[...(Array.isArray(item.attachments)?item.attachments:[]),...(Array.isArray(item.files)?item.files:[]),...(Array.isArray(item.documents)?item.documents:[]),...(Array.isArray(item.uploads)?item.uploads:[])] } : {}),
    };
  });
  const { site, ad_id, ad_url, title, counterpart } = kaHead(head);
  return { site, id, ad_id, ad_url, title, counterpart, messages };
}

export interface ContactField {
  name: string;
  required: boolean;
  label: string;
  options: string[];
  prefilled: string;
}

export function parseContactFields(body: unknown): ContactField[] {
  let holder: unknown = body;
  if (isObject(body)) holder = ["contactFields", "fields", "contact_fields", "data"].map((key) => body[key]).find(Array.isArray) ?? [];
  const found: ContactField[] = [];
  for (const item of (Array.isArray(holder) ? holder : []).slice(0, MAX_CONTACT_FIELDS)) {
    if (!isObject(item)) continue;
    const name = clean(pick(item, ["name", "key", "id", "fieldName"]), 60);
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,59}$/.test(name)) continue;
    const options = Array.isArray(item.options) ? item.options : Array.isArray(item.values) ? item.values : [];
    found.push({
      name, required: ["required", "mandatory", "isRequired"].some((key) => item[key] === true),
      label: clean(pick(item, ["label", "displayName", "title", "localizedLabel"]), 120),
      options: options.slice(0, 30).map((o) => clean(isObject(o) ? o.value : o, 60)),
      prefilled: clean(pick(item, ["value", "defaultValue", "prefilledValue"]), 200),
    });
  }
  return found;
}

export function contactPayload(wanted: ContactField[], given: Record<string, string>, text: string, adId: string): Json {
  const known = new Set(wanted.map((f) => f.name));
  const unknown = Object.keys(given).filter((key) => !known.has(key)).sort();
  if (unknown.length) throw new SiteError(`Nothing was sent. Kleinanzeigen does not ask for: ${unknown.join(", ")}.`);
  const missing = wanted.filter((f) => f.required && !given[f.name] && !f.prefilled && f.name !== "message");
  if (missing.length) {
    const listed = missing.map((f) => `${f.name} (${f.label || "no label"}${f.options.length ? `, one of: ${f.options.join(", ")}` : ""})`).join("; ");
    throw new SiteError(`Nothing was sent. This ad asks for more than a text. Ask the user for these values and pass them in contact_fields: ${listed}`);
  }
  const prefilled = Object.fromEntries(wanted.filter((f) => f.required && f.prefilled).map((f) => [f.name, f.prefilled]));
  const filled = Object.entries({ ...prefilled, ...given }).filter(([, value]) => value.trim());
  return { ...Object.fromEntries(filled), message: text, adId };
}

export function kaUserId(found: unknown): string {
  const value = isObject(found) ? pick(found, ["userId", "id", "user_id"]) : found;
  const text = clean(value, 20);
  return /^\d+$/.test(text) ? text : "";
}

export function kaClaimedUserId(access: string): string {
  const claims = jwtClaims(access);
  for (const key of ["preferred_username", "uid", "userId", "user_id", "sub"]) {
    const found = kaUserId(claims[key]);
    if (found) return found;
  }
  return "";
}

export function kaEmail(found: unknown): string {
  const text = typeof found === "string" ? found.trim() : "";
  return EMAIL.test(text) ? text : "";
}

export function kaClaimedEmail(access: string): string {
  for (const [key, value] of Object.entries(jwtClaims(access))) {
    if (/(^|[/:._-])email$/i.test(key) && kaEmail(value)) return kaEmail(value);
  }
  return "";
}

export function kaHeaders(version: string | undefined): Record<string, string> {
  const app = (version ?? "").trim() || DEFAULT_APP_VERSION;
  return {
    "User-Agent": `Kleinanzeigen/${app} (Android 14; Pixel 8)`, "X-ECG-USER-AGENT": `ebayk-android-app-${app}`,
    "X-ECG-USER-VERSION": app, Accept: "application/json",
  };
}

export class KaAccount implements Account<KaState> {
  constructor(public state: KaState, private readonly io: Io, private readonly persist: Persist<KaState>, private readonly version?: string) {}

  private headers(mode: "bearer" | "belen" | null): Record<string, string> {
    const headers: Record<string, string> = { ...kaHeaders(this.version) };
    if (mode === "belen") {
      headers.Authorization = KA_APP_BASIC;
      headers["X-ECG-Authorization-User"] = this.state.access_token ?? "";
    } else if (mode === "bearer") {
      headers.Authorization = `Bearer ${this.state.access_token}`;
    }
    return headers;
  }

  private async save(): Promise<void> {
    this.state = { ...this.state, saved_at: new Date(this.io.now()).toISOString() };
    await this.persist(this.state);
  }

  adopt(access: unknown, refresh: unknown, expiresIn: unknown, user: unknown): void {
    const next: KaState = { ...this.state, access_token: tokenText(access, "access token") };
    if (typeof refresh === "string" && refresh) next.refresh_token = tokenText(refresh, "refresh token");
    const expiry = jwtClaims(next.access_token!).exp;
    next.expires_at = typeof expiresIn === "number" ? this.io.now() / 1000 + expiresIn : typeof expiry === "number" ? expiry : null;
    next.user_id = kaUserId(user) || kaClaimedUserId(next.access_token!) || next.user_id;
    this.state = next;
  }

  private async websiteToken(cookies: string): Promise<{ reply: Reply; header: string }> {
    const reply = await exchange(this.io.fetcher, "GET", `${KA_BASE}/m-access-token.json`,
      { Accept: "application/json", "User-Agent": pageUserAgent(), Cookie: cookies });
    return { reply, header: reply.status === 200 ? (reply.headers.get("authorization") ?? "") : "" };
  }

  private async loadHomePage(cookies: string): Promise<string> {
    let jar = cookies;
    let next = `${KA_BASE}/`;
    for (let hop = 0; hop < KA_PAGE_HOPS && next; hop++) {
      const reply = await exchange(this.io.fetcher, "GET", next, { Accept: "text/html", "User-Agent": pageUserAgent(), Cookie: jar });
      jar = mergeCookies(jar, reply.setCookies);
      const location = reply.status >= 300 && reply.status < 400 ? reply.headers.get("location") : null;
      const target = location ? new URL(location, next) : null;
      next = target && target.host === KA_HOST ? target.toString() : "";
    }
    return jar;
  }

  private async renewFromWebsite(): Promise<void> {
    let cookies = this.state.cookies ?? "";
    let { reply, header } = await this.websiteToken(cookies);
    if (!header && reply.status !== 429 && reply.status < 500) {
      cookies = await this.loadHomePage(mergeCookies(cookies, reply.setCookies));
      ({ reply, header } = await this.websiteToken(cookies));
    }
    if (!header) {
      if (reply.status === 429) throw new SiteError("Kleinanzeigen is rate limiting this server. Wait before trying again.");
      if (reply.status >= 500) throw new ServerFailure(`Kleinanzeigen answered with status ${reply.status}.`);
      throw new NotLoggedIn(`Kleinanzeigen ended the website session. ${LOGIN_HINT}`);
    }
    const access = tokenText(header, "access token");
    const expiration = isObject(reply.json) && typeof reply.json.expiration === "number" ? reply.json.expiration / 1000 : jwtClaims(access).exp;
    this.state = {
      ...this.state, access_token: access, cookies: mergeCookies(cookies, reply.setCookies),
      expires_at: typeof expiration === "number" ? expiration : null,
    };
    await this.save();
  }

  async refresh(): Promise<void> {
    if (this.state.cookies) return this.renewFromWebsite();
    if (!this.state.refresh_token) throw new NotLoggedIn(`The Kleinanzeigen session has expired and no refresh token is stored. ${LOGIN_HINT}`);
    const reply = await exchange(this.io.fetcher, "POST", `${KA_GATEWAY}/auth/refresh`, this.headers(null), { refreshToken: this.state.refresh_token });
    if (reply.text.slice(0, 20000).includes("invalid_grant") || [400, 401, 403].includes(reply.status)) {
      throw new NotLoggedIn(`Kleinanzeigen did not renew the session. ${LOGIN_HINT}`);
    }
    const body = interpret(reply, "Kleinanzeigen");
    if (!isObject(body) || !body.accessToken) throw new NotLoggedIn(`Kleinanzeigen did not renew the session. ${LOGIN_HINT}`);
    this.adopt(body.accessToken, body.refreshToken, body.expiresInSeconds, body.user);
    if (this.state.user_id) await this.save();
  }

  private async current(): Promise<void> {
    const expires = this.state.expires_at;
    if (!this.state.access_token || (expires && this.io.now() / 1000 > expires - EXPIRY_MARGIN_SECONDS)) await beforeSend(() => this.refresh());
  }

  async ensureCurrent(): Promise<void> {
    await this.current();
  }

  private async email(): Promise<string> {
    const known = kaEmail(this.state.email) || kaClaimedEmail(this.state.access_token ?? "");
    if (known) return known;
    if (this.state.cookies) {
      const reply = await exchange(this.io.fetcher, "GET", `${KA_BASE}/m-mein-profil.json`, { ...kaHeaders(this.version), Cookie: this.state.cookies });
      const found = kaEmail(isObject(reply.json) ? pick(reply.json, ["email", "emailAddress", "userEmail"]) : null);
      if (found) {
        this.state = { ...this.state, email: found };
        await this.save();
        return found;
      }
    }
    throw new SiteError("Nothing was sent. The stored Kleinanzeigen session does not name the account email, which the app API needs to sign a first message.");
  }

  private async appCall(method: string, path: string, payload?: unknown, extra: Record<string, string> = {}, allowWrite = false): Promise<unknown> {
    await this.current();
    for (const renew of [false, true]) {
      if (renew) {
        if (!this.state.refresh_token && !this.state.cookies) break;
        await beforeSend(() => this.refresh());
      }
      const headers = {
        ...kaHeaders(this.version), Authorization: KA_APP_BASIC,
        "X-ECG-Authorization-User": `email=${await this.email()},access=${this.state.access_token}`, ...extra,
      };
      try {
        return interpret(await exchange(this.io.fetcher, method, `${KA_APP_API}${path}`, headers, payload, allowWrite), "Kleinanzeigen");
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error;
      }
    }
    throw new NotLoggedIn(`Kleinanzeigen rejected the session. ${LOGIN_HINT}`);
  }

  private async call(method: string, path: string, payload?: unknown, extra: Record<string, string> = {}, allowWrite = false): Promise<unknown> {
    await this.current();
    const first = this.state.auth_mode ?? "bearer";
    const steps: [("bearer" | "belen"), boolean][] = [[first, false], [first, true], [first === "bearer" ? "belen" : "bearer", false]];
    for (const [mode, renew] of steps) {
      if (renew) {
        if (!this.state.refresh_token && !this.state.cookies) continue;
        await beforeSend(() => this.refresh());
      }
      try {
        const body = interpret(await exchange(this.io.fetcher, method, `${KA_GATEWAY}${path}`, { ...this.headers(mode), ...extra }, payload, allowWrite), "Kleinanzeigen");
        if (mode !== this.state.auth_mode) {
          this.state = { ...this.state, auth_mode: mode };
          await this.save();
        }
        return body;
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error;
      }
    }
    throw new NotLoggedIn(`Kleinanzeigen rejected the session. ${LOGIN_HINT}`);
  }

  private thread(id: string): string {
    if (!KA_ID.test(id)) throw new SiteError("A Kleinanzeigen conversation id is the id returned by list_conversations.");
    return `/messagebox/api/users/${this.state.user_id}/conversations/${encodeURIComponent(id)}`;
  }

  async conversations(page: number, limit: number): Promise<ConversationList> {
    const query = new URLSearchParams({ page: String(page - 1), size: String(limit) });
    return parseKaConversations(await this.call("GET", `/messagebox/api/users/${this.state.user_id}/conversations?${query}`));
  }

  async conversation(id: string): Promise<ConversationDetail> {
    const path = `${this.thread(id)}?contentWarnings=true`;
    try {
      return parseKaConversation(await this.call("PATCH", path), id);
    } catch (error) {
      if (!(error instanceof MethodRejected)) throw error;
      return parseKaConversation(await this.call("GET", path), id);
    }
  }

  async reply(id: string, text: string): Promise<void> {
    await this.call("POST", `${this.thread(id)}?warnPhoneNumber=false&warnEmail=false&warnBankDetails=false&channel=`, { message: text }, {}, true);
  }

  async replyWithFiles(id: string, text: string, files: OutgoingFile[]): Promise<void> {
    if (!files.length) return this.reply(id, text);
    for (const file of files) {
      if (!(KA_ATTACHMENT_MIMES as readonly string[]).includes(file.mime)) {
        throw new SiteError(`Kleinanzeigen only accepts pictures (JPEG or PNG); ${file.filename} is ${file.mime}. Nothing was sent.`);
      }
    }
    // The messagebox web app sends a multipart form: one "attachment" part per picture and the text as a JSON part "message".
    const form = new FormData();
    files.forEach((file, index) => {
      const extension = file.mime === "image/png" ? "png" : "jpg";
      form.append("attachment", new Blob([file.bytes as unknown as ArrayBuffer], { type: file.mime }), `attachment-${index}-${this.io.now()}.${extension}`);
    });
    form.append("message", new Blob([JSON.stringify({ message: text })], { type: "application/json" }));
    await this.call("POST", `${this.thread(id)}?warnPhoneNumber=false&warnEmail=false&warnBankDetails=false`, form, {}, true);
  }

  async contactFields(adId: string): Promise<ContactField[]> {
    if (!AD_ID.test(adId)) throw new SiteError("The ad has no Kleinanzeigen ad id.");
    return parseContactFields(await this.appCall("GET", `/api/users/${this.state.user_id}/ad-metadata/${adId}/contact-fields-v2`));
  }

  async contact(adId: string, text: string, fields: Record<string, string>): Promise<string | null> {
    const payload = contactPayload(await beforeSend(() => this.contactFields(adId)), fields, text, adId);
    const body = await this.appCall("POST", `/api/users/${this.state.user_id}/conversations`, payload,
      { "X-EBAYK-WENKSE-SESSION-ID": crypto.randomUUID().replace(/-/g, "") }, true);
    return isObject(body) ? clean(body.conversationId ?? body.id, 120) || null : null;
  }

  private ownAdPath(adId: string): string {
    if (!AD_ID.test(adId)) throw new SiteError("Nothing was changed. The ad has no Kleinanzeigen ad id.");
    if (!/^\d+$/.test(this.state.user_id)) throw new SiteError("The stored Kleinanzeigen session has no user id. Connect the account again.");
    return `/api/users/${this.state.user_id}/ads/${adId}.json`;
  }

  /** The owner's own ads, from the app API. */
  async listOwnAds(): Promise<Record<string, unknown>[]> {
    if (!/^\d+$/.test(this.state.user_id)) throw new SiteError("The stored Kleinanzeigen session has no user id. Connect the account again.");
    const body = await this.appCall("GET", `/api/users/${this.state.user_id}/ads.json?size=100&page=0`);
    return parseOwnAdList(body);
  }

  async ownAd(adId: string): Promise<Record<string, unknown>> {
    const body = await this.appCall("GET", this.ownAdPath(adId));
    const own = readOwnAd(body, adId, this.state.user_id, false);
    let parts: AdParts | null = null;
    let editable: string | true = true;
    try {
      parts = readOwnAd(body, adId, this.state.user_id).parts;
    } catch (error) {
      editable = error instanceof SiteError ? error.message : "The ad cannot be read completely.";
    }
    return { ...ownAdSummary({ ...own, parts }, adId), editable };
  }

  /** Changes title, description, price or attributes of an own ad. The whole ad goes back as the app sends it, then it is read again and compared. */
  async editAd(adId: string, changes: AdChanges): Promise<Record<string, unknown>> {
    const unchanged = (error: unknown) => (error instanceof SiteError && !error.message.startsWith("Nothing was changed.") ? new SiteError(`Nothing was changed. ${error.message}`) : error);
    let path: string;
    try { path = this.ownAdPath(adId); } catch (error) { throw unchanged(error); }
    const fetched = await beforeSend(() => this.appCall("GET", path));
    let current: OwnAd;
    let planned: { parts: AdParts; expected: string[] };
    let price: number;
    let priceType: PriceType | "PLEASE_CONTACT";
    try {
      current = readOwnAd(fetched, adId, this.state.user_id);
      planned = applyChanges(current.parts!, changes);
      if (changes.price !== undefined || changes.priceType !== undefined) {
        price = changes.price ?? current.price ?? NaN;
        if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE_EUR) throw new SiteError("The price must be between 0 and 1,000,000 euros.");
        // On the wire "PLEASE_CONTACT" with an amount is VB (Verhandlungsbasis), as the app's own create flow sends it.
        if (changes.priceType === "NEGOTIABLE") priceType = "PLEASE_CONTACT";
        else if (changes.priceType === "FIXED" || changes.priceType === "SPECIFIED_AMOUNT") priceType = "SPECIFIED_AMOUNT";
        else if (current.priceType === "SPECIFIED_AMOUNT" || current.priceType === "PLEASE_CONTACT" || current.priceType === "NEGOTIABLE") priceType = current.priceType as PriceType | "PLEASE_CONTACT";
        else priceType = targetPriceType(current, undefined);
      } else {
        if (current.price === null) throw new SiteError("The ad has no readable price, so it cannot be sent back whole.");
        price = current.price;
        const type = current.priceType;
        if (type !== "SPECIFIED_AMOUNT" && type !== "NEGOTIABLE" && type !== "PLEASE_CONTACT") throw new SiteError(`The ad's price type ${type ?? "unknown"} cannot be sent back.`);
        priceType = type;
      }
    } catch (error) { throw unchanged(error); }
    const priceChanged = price !== current.price || priceType !== current.priceType;
    const before = ownAdSummary(current, adId);
    if (!planned.expected.length && !priceChanged) return { ok: true, changed: false, ad: before };
    const body = new RawBody(buildAdXml(planned.parts, await beforeSend(() => this.email()), price, priceType), KA_AD_CONTENT_TYPE);
    await this.appCall("PUT", path, body, { "X-EBAYK-WENKSE-SESSION-ID": crypto.randomUUID().replace(/-/g, "") }, true);
    let after: OwnAd;
    try {
      after = readOwnAd(await this.appCall("GET", path), adId, this.state.user_id, false);
    } catch (error) {
      const cause = error instanceof SiteError ? `${error.message.replace(/^Nothing was (?:changed|sent)\.\s*/, "")} ` : "";
      throw new EditUnverified(`Kleinanzeigen accepted the update, but reading the ad afterwards failed. ${cause}Check the ad on kleinanzeigen.de before trying again.`);
    }
    const drifted = changedParts(current, after).filter((name) => !planned.expected.includes(name));
    if (drifted.length) {
      throw new SiteError(`Kleinanzeigen accepted the update, but these parts of the ad changed unexpectedly: ${drifted.join(", ")}. Check the ad on kleinanzeigen.de now.`);
    }
    const missing = planned.expected.filter((name) => current.content[name] === after.content[name]);
    if (priceChanged && (after.price !== price || after.priceType !== priceType)) missing.push("price");
    if (missing.length) {
      throw new EditUnverified(`Kleinanzeigen answered without an error, but ${missing.join(", ")} still read${missing.length === 1 ? "s" : ""} as before. The ad may be under review; check it on kleinanzeigen.de before trying again.`);
    }
    return { ok: true, changed: true, changed_parts: [...planned.expected, ...(priceChanged ? ["price"] : [])], before, after: ownAdSummary({ ...after, parts: planned.parts }, adId) };
  }

  async uploadPhoto(bytes: Uint8Array): Promise<PictureLink[]> {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new SiteError("Kleinanzeigen ad photos must be JPEG.");
    if (bytes.byteLength > MAX_PHOTO_BYTES * 8) throw new SiteError("The photo is larger than 8 MB.");
    const form = photoForm(bytes);
    return uploadedLinks(await this.appCall("POST", "/api/pictures.json", new RawBody(form.body, form.contentType), {}, true));
  }

  async addPhotos(adId: string, photos: PictureLink[][]): Promise<{ photos_before: number; photos: number }> {
    const path = this.ownAdPath(adId);
    const current = readOwnAd(await beforeSend(() => this.appCall("GET", path)), adId, this.state.user_id);
    const parts = current.parts!;
    const type = current.priceType;
    if (current.price === null || (type !== "SPECIFIED_AMOUNT" && type !== "NEGOTIABLE" && type !== "PLEASE_CONTACT")) {
      throw new SiteError("Nothing was changed. The ad has no readable price, so it cannot be sent back whole.");
    }
    const before = parts.pictures.length;
    if (before + photos.length > MAX_AD_PHOTOS) throw new SiteError(`Nothing was changed. The ad would have more than ${MAX_AD_PHOTOS} photos.`);
    const next = { ...parts, pictures: [...parts.pictures, ...photos] };
    const body = new RawBody(buildAdXml(next, await beforeSend(() => this.email()), current.price, type), KA_AD_CONTENT_TYPE);
    await this.appCall("PUT", path, body, { "X-EBAYK-WENKSE-SESSION-ID": crypto.randomUUID().replace(/-/g, "") }, true);
    let after: OwnAd;
    let stored: unknown;
    try {
      stored = await this.appCall("GET", path);
      after = readOwnAd(stored, adId, this.state.user_id, false);
    } catch {
      throw new EditUnverified("Kleinanzeigen accepted the update, but reading the ad afterwards failed.");
    }
    const drifted = changedParts(current, after).filter((name) => name !== "pictures");
    if (after.price !== current.price || after.priceType !== type) drifted.push("price");
    if (drifted.length) throw new SiteError(`Kleinanzeigen accepted the update, but these parts of the ad now read differently than before: ${drifted.join(", ")}. Check the ad on kleinanzeigen.de now.`);
    const count = ownAdReport(stored, adId, this.state.user_id).picture_count as number;
    if (count !== next.pictures.length) throw new EditUnverified(`Kleinanzeigen accepted the update, but the ad shows ${count} photos instead of ${next.pictures.length}.`);
    return { photos_before: before, photos: count };
  }

  async keepAlive(): Promise<void> {
    const expires = this.state.expires_at;
    if (!this.state.access_token || !expires || expires - this.io.now() / 1000 < KEEPALIVE_RENEW_SECONDS) await this.refresh();
  }

  async logout(): Promise<void> {
    return;
  }
}

const IS24_INBOX = `https://${IS24_HOST}/nachrichten-manager/api/seeker/conversations`;
const IS24_XSRF_HEADER = "x-xsrf-communication-mgr-token";
const IS24_ATTACHMENTS = `https://${IS24_HOST}/nachrichten-manager/api/attachments`;
const IS24_THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;
const IS24_AD_ID = /^\d{6,12}$/;
const IS24_MAX_LIST = 100;
const IS24_SELF = /^seeker$/i;

const is24Address = (value: unknown): string => {
  if (!isObject(value)) return "";
  const street = [clean(value.street, 120), clean(value.houseNumber, 20)].filter(Boolean).join(" ");
  const city = [clean(value.postcode, 10), clean(value.city, 120)].filter(Boolean).join(" ");
  return [street, city].filter(Boolean).join(", ");
};

function is24Head(item: Json): ConversationHead {
  const reference = clean(item.referenceId, 20);
  const details = isObject(item.shortDetails) && isObject(item.shortDetails.details) ? item.shortDetails.details : {};
  const facts = [clean(details.price, 40), clean(details.livingSpace, 40), clean(details.numberOfRooms, 40)].filter(Boolean).join(", ");
  return {
    site: "immoscout", id: clean(item.conversationId, 80), ad_id: /^\d{6,12}$/.test(reference) ? reference : null,
    ad_url: /^\d{6,12}$/.test(reference) ? `https://${IS24_HOST}/expose/${reference}` : null,
    title: [is24Address(item.address), facts].filter(Boolean).join(" | "),
    counterpart: clean(item.participantName, 200), last_message: clean(item.previewMessage, 500),
    last_message_at: clean(item.lastUpdateDateTime, 40) || null,
    unread: typeof item.read === "boolean" ? !item.read : null, unread_count: null,
  };
}

export function parseIs24Conversations(body: unknown): ConversationList {
  const items = isObject(body) && Array.isArray(body.conversations) ? body.conversations : [];
  const conversations = items.filter(isObject).slice(0, MAX_ITEMS).map(is24Head).filter((c) => c.id);
  return { conversations, unread_total: conversations.filter((c) => c.unread === true).length };
}

export function parseIs24Conversation(body: unknown, id: string, selfSsoId: string | null = null): ConversationDetail {
  const root = isObject(body) ? body : {};
  const head = isObject(root.conversation) ? is24Head(root.conversation) : null;
  // In a conversation about the owner's own listing IS24 names the owner as participant and the owner writes as REALTOR.
  const participant = isObject(root.conversation) ? clean(root.conversation.participantSsoId, 30) : "";
  const ownListing = Boolean(selfSsoId && participant && participant === selfSsoId);
  const selfRole = ownListing ? /^realtor$/i : IS24_SELF;
  const reference = isObject(root.referenceData) ? clean(root.referenceData.title, 300) : "";
  const realtor = isObject(root.realtorData) ? clean(root.realtorData.realtorName, 200) : "";
  const counterpart = head?.counterpart || realtor;
  const messages: Message[] = [];
  for (const item of (Array.isArray(root.messages) ? root.messages : []).filter(isObject).slice(0, MAX_ITEMS)) {
    const role = clean(item.userType, 40);
    const mine = role ? selfRole.test(role) : null;
    messages.push({
      id: clean(item.id, 80), from_me: mine, sender: mine === true ? "me" : ownListing ? "" : counterpart,
      text: clean(item.message, 20000), sent_at: clean(item.creationDateTime, 40) || null,
      kind: [clean(item.messageType, 40), item.autoReply === true ? "auto_reply" : ""].filter(Boolean).join(" ") || "text",
      ...(["attachments","files","documents","uploads"].some((key)=>Array.isArray(item[key])) ? { attachments:[...(Array.isArray(item.attachments)?item.attachments:[]),...(Array.isArray(item.files)?item.files:[]),...(Array.isArray(item.documents)?item.documents:[]),...(Array.isArray(item.uploads)?item.uploads:[])] } : {}),
    });
  }
  return {
    site: "immoscout", id, ad_id: head?.ad_id ?? null, ad_url: head?.ad_url ?? null,
    title: reference || head?.title || "", counterpart: ownListing ? "" : counterpart, messages,
    ...(ownListing ? { own_listing: true } : {}),
  };
}

async function is24TokenCall(io: Io, params: Record<string, string>): Promise<Is24Tokens> {
  const body = new URLSearchParams({ client_id: IS24_APP_CLIENT, ...params }).toString();
  let response: Response;
  let text: string;
  try {
    response = await io.fetcher(IS24_TOKEN, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": IS24_APP_USER_AGENT }, body,
    });
    text = await response.text();
  } catch {
    throw new TransportFailure("Network failure while talking to the ImmoScout24 sign-in.");
  }
  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (response.status !== 200 || !isObject(json) || typeof json.access_token !== "string") {
    const detail = isObject(json) ? clean(pick(json, ["error_description", "error"]), 160) : "";
    throw new SiteError(`ImmoScout24 did not return a token${detail ? `: ${detail}` : ` (HTTP ${response.status})`}. Sign in again.`);
  }
  const access = tokenText(json.access_token, "ImmoScout24 access token");
  const refresh = typeof json.refresh_token === "string" && json.refresh_token ? tokenText(json.refresh_token, "ImmoScout24 refresh token") : undefined;
  const claimExp = jwtClaims(access).exp;
  const expires = typeof json.expires_in === "number" ? io.now() / 1000 + json.expires_in : typeof claimExp === "number" ? claimExp : null;
  return { access_token: access, refresh_token: refresh, expires_at: expires };
}

export function is24RefreshToken(io: Io, refresh: string): Promise<Is24Tokens> {
  return is24TokenCall(io, { grant_type: "refresh_token", refresh_token: refresh, scope: IS24_SCOPE });
}

interface Is24ContactVariant {
  userAgent?: string;
  query?: string;
  bodyPatch?: Record<string, unknown>;
  formPatch?: Record<string, unknown>;
  headers?: Record<string, string>;
}

function jsonRecord(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    throw new SiteError("A probe patch is not valid JSON.");
  }
}

export function is24RealEstateType(expose: unknown): string {
  const header = isObject(expose) && isObject(expose.header) ? expose.header : {};
  const raw = typeof header.realEstateType === "string" ? header.realEstateType.toLowerCase() : "";
  return IS24_REAL_ESTATE_TYPES.find((name) => name.toLowerCase() === raw) ?? IS24_DEFAULT_REAL_ESTATE_TYPE;
}

function stringRecord(record: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!record) return undefined;
  return Object.fromEntries(Object.entries(record).flatMap(([name, value]) => (typeof value === "string" ? [[name, value]] : [])));
}

export class Is24Account implements Account<Is24State> {
  constructor(public state: Is24State, private readonly io: Io, private readonly persist: Persist<Is24State>) {}

  get canSend(): boolean {
    return Boolean(this.state.cookies || this.state.refresh_token);
  }

  private async webSend(path: string, payload: unknown, target = IS24_INBOX): Promise<unknown> {
    const base = { Accept: "application/json", "User-Agent": pageUserAgent(), Origin: `https://${IS24_HOST}`, Referer: `https://${IS24_HOST}/nachrichten-manager/` };
    const cookies = withoutBotTokens(this.state.cookies);
    const first = await beforeSend(() => exchange(this.io.fetcher, "GET", `${IS24_INBOX}?limit=1`, { ...base, Cookie: cookies }));
    if (first.status === 401 || first.status === 403 || (first.status >= 300 && first.status < 400)) {
      throw new NotLoggedIn(`The ImmoScout24 session has expired, so nothing was sent. ${LOGIN_HINT}`);
    }
    const token = first.headers.get(IS24_XSRF_HEADER) ?? "";
    if (first.status !== 200 || !token) throw new NotAttempted(`ImmoScout24 did not hand out a form token (HTTP ${first.status}).`);
    const reply = await exchange(this.io.fetcher, "POST", path ? `${target}/${path}` : target,
      { ...base, Cookie: withoutBotTokens(mergeCookies(cookies, first.setCookies)), [IS24_XSRF_HEADER]: token }, payload, true);
    if (reply.status === 401) throw new NotLoggedIn(`The ImmoScout24 session has expired, so nothing was sent. ${LOGIN_HINT}`);
    return interpret(reply, "immobilienscout24");
  }

  private async bearer(): Promise<string> {
    if (!this.state.access_token && !this.state.refresh_token) throw new NotLoggedIn(`ImmoScout24 sending needs the one-time app sign-in. ${LOGIN_HINT}`);
    const fresh = this.state.access_token && (!this.state.expires_at || this.io.now() / 1000 < this.state.expires_at - EXPIRY_MARGIN_SECONDS);
    if (fresh) return this.state.access_token as string;
    if (!this.state.refresh_token) throw new NotLoggedIn(`The ImmoScout24 app sign-in has expired. ${LOGIN_HINT}`);
    const tokens = await is24RefreshToken(this.io, this.state.refresh_token);
    this.state = {
      ...this.state, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? this.state.refresh_token,
      expires_at: tokens.expires_at, saved_at: new Date(this.io.now()).toISOString(),
    };
    await this.persist(this.state);
    return this.state.access_token as string;
  }

  private async send(path: string, payload: unknown): Promise<unknown> {
    const token = await beforeSend(() => this.bearer());
    const reply = await exchange(this.io.fetcher, "POST", `${IS24_MSG_API}/${path}`, {
      Accept: "application/json", "User-Agent": IS24_APP_USER_AGENT, Authorization: `Bearer ${token}`,
    }, payload, true);
    if (reply.status === 401 || reply.status === 403) throw new Unauthorized(`ImmoScout24 rejected the app session.`);
    return interpret(reply, "immobilienscout24");
  }

  async messagingProbe(): Promise<{ status: number; shape: string; keys: string[]; item_keys: string[] }> {
    const token = await this.bearer();
    const reply = await exchange(this.io.fetcher, "GET", `${IS24_MSG_API}/seeker/conversations?limit=2`, {
      Accept: "application/json", "User-Agent": IS24_APP_USER_AGENT, Authorization: `Bearer ${token}`,
    });
    const body = reply.json;
    const asArray = Array.isArray(body) ? body : isObject(body) && Array.isArray(body.conversations) ? body.conversations : null;
    const first = asArray ? asArray[0] : isObject(body) ? body : undefined;
    return {
      status: reply.status,
      shape: Array.isArray(body) ? `array[${body.length}]` : isObject(body) ? "object" : typeof body,
      keys: isObject(body) ? Object.keys(body).slice(0, 25) : [],
      item_keys: isObject(first) ? Object.keys(first).slice(0, 25) : [],
    };
  }

  private async read(url: string): Promise<unknown> {
    const reply = await exchange(this.io.fetcher, "GET", url, {
      Accept: "application/json", "User-Agent": pageUserAgent(), Cookie: withoutBotTokens(this.state.cookies),
    });
    if (reply.status === 401 || reply.status === 403 || (reply.status >= 300 && reply.status < 400)) {
      throw new NotLoggedIn(`The ImmoScout24 session has expired. ${LOGIN_HINT}`);
    }
    if (reply.json === undefined && /awswaf|captcha|kein roboter/i.test(reply.text)) {
      throw new SiteError("immobilienscout24 answered with a bot check. Do not retry; this server never solves captchas.");
    }
    if (reply.status !== 200 || reply.json === undefined) throw new SiteError(`immobilienscout24 answered HTTP ${reply.status}.`);
    const merged = withoutBotTokens(mergeCookies(this.state.cookies, reply.setCookies));
    if (merged !== withoutBotTokens(this.state.cookies)) {
      this.state = { ...this.state, cookies: merged, saved_at: new Date(this.io.now()).toISOString() };
      await this.persist(this.state);
    }
    return reply.json;
  }

  async conversations(page: number, limit: number): Promise<ConversationList> {
    const want = Math.min(page * limit, IS24_MAX_LIST);
    const all = parseIs24Conversations(await this.read(`${IS24_INBOX}?limit=${want}`));
    return { ...all, conversations: all.conversations.slice((page - 1) * limit, page * limit) };
  }

  async conversation(id: string): Promise<ConversationDetail> {
    if (!IS24_THREAD_ID.test(id)) throw new SiteError("That is not an ImmoScout24 conversation id. Take it from list_conversations.");
    const body = await this.read(`${IS24_INBOX}/${encodeURIComponent(id)}`);
    return parseIs24Conversation(body, id, await this.selfSsoId());
  }

  /** Own ssoId, looked up once and kept with the session; null when it cannot be read (seeker view is assumed then). */
  private async selfSsoId(): Promise<string | null> {
    if (this.state.sso_id) return this.state.sso_id;
    let found: string | null = null;
    try {
      if (this.state.sso_cookies || this.state.cookies) {
        const reply = await exchange(this.io.fetcher, "GET", `https://${IS24_SSO_HOST}/sso/me`, {
          Accept: "application/json", "User-Agent": pageUserAgent(), Cookie: withoutBotTokens(this.state.sso_cookies || this.state.cookies),
        });
        const value = reply.status === 200 && isObject(reply.json) ? reply.json.ssoId : null;
        if ((typeof value === "string" || typeof value === "number") && /^\d{3,20}$/.test(String(value))) found = String(value);
      }
    } catch { /* fall through */ }
    if (!found) return null;
    this.state = { ...this.state, sso_id: found };
    await this.persist(this.state);
    return found;
  }

  async replyWithFiles(id: string, text: string, files: OutgoingFile[]): Promise<void> {
    if (!files.length) return this.reply(id, text);
    if (!IS24_THREAD_ID.test(id)) throw new SiteError("That is not an ImmoScout24 conversation id. Take it from list_conversations.");
    if (!this.state.cookies) throw new SiteError("Sending files on ImmoScout24 needs the website session (cookie login). Nothing was sent.");
    for (const file of files) {
      if (!(IS24_ATTACHMENT_MIMES as readonly string[]).includes(file.mime)) {
        throw new SiteError(`ImmoScout24 does not take ${file.mime} files (${file.filename}). Nothing was sent.`);
      }
    }
    // Same flow as the web messenger: ask for a pre-signed S3 upload URL per file, PUT the bytes, then send the message with the upload ids.
    const uploadIds: string[] = [];
    for (const file of files) {
      const answer = await this.webSend("", { contentLength: file.bytes.byteLength, mimeType: file.mime, originalFileName: file.filename }, IS24_ATTACHMENTS);
      const record = isObject(answer) ? answer : {};
      const uploadId = typeof record.id === "string" || typeof record.id === "number" ? String(record.id) : "";
      const uploadUrl = typeof record.uploadUrl === "string" ? record.uploadUrl : "";
      if (!uploadId || !isIs24UploadUrl(uploadUrl)) throw new NotAttempted("ImmoScout24 did not hand out an upload link. Nothing was sent.");
      let put: Response;
      try {
        put = await fetch(uploadUrl, {
          method: "PUT", body: file.bytes as BodyInit, redirect: "manual", signal: AbortSignal.timeout(60_000),
          headers: { "x-amz-server-side-encryption": "AES256", "Content-Type": file.mime },
        });
        await put.arrayBuffer().catch(() => undefined);
      } catch {
        throw new NotAttempted(`Uploading ${file.filename} to ImmoScout24 failed. Nothing was sent.`);
      }
      if (!put.ok) throw new NotAttempted(`ImmoScout24 storage refused ${file.filename} (HTTP ${put.status}). Nothing was sent.`);
      uploadIds.push(uploadId);
    }
    await this.webSend(`${encodeURIComponent(id)}/messages?type=CONVERSATION`, { message: text, uploadIds });
  }

  async reply(id: string, text: string): Promise<void> {
    if (!IS24_THREAD_ID.test(id)) throw new SiteError("That is not an ImmoScout24 conversation id. Take it from list_conversations.");
    const path = `${encodeURIComponent(id)}/messages?type=CONVERSATION`;
    if (this.state.cookies) await this.webSend(path, { message: text });
    else await this.send(`seeker/conversations/${path}`, { sendMail: true, text, uploadIds: [] });
  }

  private async appGet(path: string): Promise<Reply> {
    const token = await beforeSend(() => this.bearer());
    return exchange(this.io.fetcher, "GET", `${IS24_MOBILE_API}/${path}`, {
      Accept: "application/json", "User-Agent": IS24_APP_USER_AGENT, Authorization: `Bearer ${token}`,
    });
  }

  private async identity(override: Record<string, string> = {}): Promise<Is24ContactIdentity> {
    const account = interpret(await beforeSend(() => this.appGet("account/v2.0/user/me")), "immobilienscout24");
    const ssoId = isObject(account) && (typeof account.ssoId === "number" || typeof account.ssoId === "string")
      ? String(account.ssoId) : null;
    const profile = await beforeSend(() => this.appGet("searcher/me/userprofile"));
    const personal = profile.status === 200 && isObject(profile.json)
      ? (isObject(profile.json.personalInformation) ? profile.json.personalInformation : isObject(profile.json.contact) ? profile.json.contact : profile.json)
      : {};
    return {
      ssoId,
      email: firstString(account, ["email"]) ?? firstString(personal, ["emailAddress", "email"]),
      firstname: firstString(override, ["firstname", "firstName"]) ?? firstString(personal, ["firstname", "firstName"]),
      lastname: firstString(override, ["lastname", "lastName"]) ?? firstString(personal, ["lastname", "lastName"]),
      salutation: firstString(override, ["salutation"]) ?? firstString(personal, ["salutation", "title"]),
    };
  }

  private contactBody(text: string, ident: Is24ContactIdentity, realEstateType: string, doNotSend: boolean): unknown {
    const form: Record<string, unknown> = {};
    for (const field of IS24_CONTACT_FORM_FIELDS) form[field] = null;
    form.salutation = ident.salutation ?? "NO_SALUTATION";
    form.firstname = ident.firstname;
    form.lastname = ident.lastname;
    form.emailAddress = ident.email;
    form.message = text;
    form.privacyPolicyAccepted = true;
    form.sendProfile = false;
    return {
      "expose.contactForm": form, ssoId: ident.ssoId, realEstateType,
      supportedScreens: [...IS24_SUPPORTED_SCREENS], requestCount: 0, doNotSend, entitlements: [], isTenantNetworkListing: false,
    };
  }

  private async realEstateType(adId: string): Promise<string> {
    const expose = await beforeSend(() => this.appGet(`expose/${encodeURIComponent(adId)}`));
    return is24RealEstateType(expose.status === 200 ? expose.json : undefined);
  }

  private async postContact(adId: string, text: string, doNotSend: boolean, ident: Is24ContactIdentity, realEstateType: string, variant: Is24ContactVariant = {}): Promise<Reply> {
    const built = this.contactBody(text, ident, realEstateType, doNotSend) as Record<string, unknown>;
    const form = { ...(built["expose.contactForm"] as Record<string, unknown>), ...variant.formPatch };
    const body = { ...built, ...variant.bodyPatch, "expose.contactForm": form, doNotSend };
    const token = await beforeSend(() => this.bearer());
    const url = `${IS24_MOBILE_API}/expose/${encodeURIComponent(adId)}/contact${variant.query ? `?${variant.query}` : ""}`;
    return exchange(this.io.fetcher, "POST", url, {
      Accept: "application/json", "User-Agent": variant.userAgent ?? IS24_APP_USER_AGENT, Authorization: `Bearer ${token}`, ...variant.headers,
    }, body);
  }

  async contact(adId: string, text: string, fields: Record<string, string> = {}): Promise<string | null> {
    if (!IS24_AD_ID.test(adId)) throw new SiteError("That is not an ImmoScout24 ad id. Take it from a search result.");
    if (!this.state.access_token && !this.state.refresh_token) {
      throw new NotAttempted(`First contact on ImmoScout24 needs the one-time app sign-in. ${LOGIN_HINT}`);
    }
    const ident = await this.identity(fields);
    const realEstateType = await this.realEstateType(adId);
    const sentAt = this.io.now();
    const reply = await this.postContact(adId, text, false, ident, realEstateType);
    if (reply.status >= 500) {
      const delivered = await this.deliveredConversation(adId, sentAt);
      if (delivered !== null) return delivered;
    }
    const json = interpret(reply, "immobilienscout24");
    if (!isObject(json) || json.confirmationScreen === undefined) {
      const keys = isObject(json) ? Object.keys(json).slice(0, 12).join(",") : "none";
      throw new ServerFailure(`immobilienscout24 answered without a contact confirmation (HTTP ${reply.status}, ${reply.contentType || "no type"}, ${reply.text.length} chars, keys ${keys}).`);
    }
    return firstString(json, ["id"]);
  }

  private async deliveredConversation(adId: string, sentAt: number): Promise<string | null> {
    if (!this.state.cookies) return null;
    try {
      const { conversations } = await this.conversations(1, 5);
      const match = conversations.find((c) => c.ad_id === adId && c.last_message_at !== null && Date.parse(c.last_message_at) >= sentAt - IS24_DELIVERY_SLACK_MS);
      return match ? match.id : null;
    } catch {
      return null;
    }
  }

  async contactProbe(adId: string, text: string, fields: Record<string, string> = {}): Promise<Record<string, unknown>> {
    if (!IS24_AD_ID.test(adId)) throw new SiteError("That is not an ImmoScout24 ad id.");
    const ident = await this.identity(fields);
    const realEstateType = fields.realEstateType ?? await this.realEstateType(adId);
    const variant: Is24ContactVariant = {
      userAgent: fields.user_agent, query: fields.query,
      bodyPatch: jsonRecord(fields.body_patch), formPatch: jsonRecord(fields.form_patch), headers: stringRecord(jsonRecord(fields.headers)),
    };
    const reply = await this.postContact(adId, text, true, ident, realEstateType, variant);
    return {
      user_agent: variant.userAgent ?? IS24_APP_USER_AGENT, realEstateType,
      identity: {
        ssoId: ident.ssoId, has_email: Boolean(ident.email),
        firstname: ident.firstname, lastname: ident.lastname, salutation: ident.salutation,
      },
      status: reply.status, response: clean(reply.text, 1200),
      header_names: [...reply.headers.keys()].sort(),
      headers: Object.fromEntries(IS24_SAFE_HEADERS.flatMap((name) => {
        const value = reply.headers.get(name);
        return value === null ? [] : [[name, clean(value, 120)]];
      })),
    };
  }

  async keepAlive(): Promise<void> {
    await this.read(`${IS24_INBOX}?limit=1`);
  }

  async logout(): Promise<void> {
    return;
  }
}


const ADS_KEY = "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}ads";

/** Parses GET /api/users/{id}/ads.json into short rows. */
export function parseOwnAdList(body: unknown): Record<string, unknown>[] {
  const holder = isObject(body) ? body[ADS_KEY] : null;
  const value = isObject(holder) ? holder.value : null;
  const list = isObject(value) ? (Array.isArray(value.ad) ? value.ad : value.ad ? [value.ad] : []) : [];
  const text = (node: unknown): string => {
    let current = node;
    for (let i = 0; i < 4 && isObject(current) && "value" in current; i++) current = current.value;
    return typeof current === "string" || typeof current === "number" ? String(current) : "";
  };
  return list.filter(isObject).map((ad) => {
    const price = isObject(ad.price) ? ad.price : {};
    const pictures = isObject(ad.pictures) && Array.isArray(ad.pictures.picture) ? ad.pictures.picture.length : 0;
    const id = String(ad.id ?? "");
    return {
      ad_id: id, url: `https://www.kleinanzeigen.de/s-anzeige/${id}`, title: clean(text(ad.title), 200),
      price: Number(text(price.amount)) || null, price_type: clean(text(price["price-type"]), 40) || null,
      status: clean(text(ad["ad-status"]), 40) || null, category_id: clean(text(isObject(ad.category) ? ad.category.id : ""), 20) || null,
      photos: pictures, posted: clean(text(ad["start-date-time"]), 40) || null,
    };
  }).filter((row) => /^\d{6,12}$/.test(String(row.ad_id)));
}

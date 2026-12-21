import { visible } from "./textutil";
import { SiteError } from "./web";
import type { Attribute, PictureLink } from "./kaEdit";

export const CREATE_PRICE_TYPES = ["SPECIFIED_AMOUNT", "NEGOTIABLE"] as const;
export type CreatePriceType = (typeof CREATE_PRICE_TYPES)[number];
export const MAX_PHOTO_BYTES = 1024 * 1024;
export const MAX_AD_PHOTOS = 10;
const PICTURE_KEY = "{http://www.ebayclassifiedsgroup.com/schema/picture/v1}picture";
const IMAGE_HOST = "img.kleinanzeigen.de";

export interface NewAd {
  title: string;
  description: string;
  price: number;
  priceType: CreatePriceType;
  categoryId: string;
  locationId: string;
  contactName: string;
  attributes: Attribute[];
  photos: PictureLink[][];
}

export interface CreatedAd {
  ad_id: string;
  url: string;
  verified: boolean;
  status: string | null;
  price: number | null;
  price_type: string | null;
  photos: number | null;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function wirePriceType(type: CreatePriceType): "SPECIFIED_AMOUNT" | "PLEASE_CONTACT" {
  return type === "NEGOTIABLE" ? "PLEASE_CONTACT" : "SPECIFIED_AMOUNT";
}

export function decodePhoto(base64: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(base64.replace(/\s+/g, ""));
  } catch {
    throw new SiteError("The photo is not valid base64.");
  }
  if (binary.length > MAX_PHOTO_BYTES) throw new SiteError(`The photo is larger than ${MAX_PHOTO_BYTES} bytes.`);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new SiteError("The photo must be a JPEG.");
  return bytes;
}

export function photoForm(photo: Uint8Array): { body: Uint8Array; contentType: string } {
  const boundary = `fs-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="IMAGE_${crypto.randomUUID()}.jpg"\r\n`
    + "Content-Type: image/jpeg\r\nContent-Transfer-Encoding: binary\r\n\r\n");
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + photo.length + tail.length);
  body.set(head, 0);
  body.set(photo, head.length);
  body.set(tail, head.length + photo.length);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

export function isPhotoLink(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === "https:" && url.hostname === IMAGE_HOST && !url.username && !url.port;
  } catch {
    return false;
  }
}

export function uploadedLinks(body: unknown): PictureLink[] {
  const holder = isObject(body) ? body[PICTURE_KEY] : null;
  const picture = isObject(holder) ? holder.value : null;
  const listed = isObject(picture) && Array.isArray(picture.link) ? picture.link.filter(isObject) : [];
  const links = listed.map((link) => ({ rel: visible(String(link.rel ?? "")).slice(0, 40), href: String(link.href ?? "") }));
  if (!links.length || links.some((link) => !link.rel || !isPhotoLink(link.href))) {
    throw new SiteError("Kleinanzeigen did not return the uploaded photo in the expected shape.");
  }
  return links;
}

export function createdId(location: string | null, body: unknown, adKey: string): string | null {
  const found = /\/ads\/(\d{6,12})(?:[./?]|$)/.exec(location ?? "")?.[1];
  if (found) return found;
  const holder = isObject(body) ? body[adKey] : null;
  const ad = isObject(holder) ? holder.value : null;
  const id = isObject(ad) ? String(ad.id ?? "") : "";
  return /^\d{6,12}$/.test(id) && !/^0+$/.test(id) ? id : null;
}

export function statusOf(body: unknown, adKey: string): string | null {
  const holder = isObject(body) ? body[adKey] : null;
  const ad = isObject(holder) ? holder.value : null;
  const status = isObject(ad) && isObject(ad["ad-status"]) ? ad["ad-status"].value : null;
  return typeof status === "string" ? visible(status).slice(0, 40) : null;
}

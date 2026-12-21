import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { OutgoingFile } from "./accountSites";

/**
 * Files the AI can attach to a message.
 *
 * - document: a file the owner put into DATA_DIR/documents on the server (Schufa, payslips, ID copy, photos …)
 * - attachment_id: an attachment already received in some conversation (forwarding)
 * - base64: raw content passed in the tool call (small files the user gave the AI directly)
 */
export interface FileSource {
  document?: string;
  attachment_id?: number;
  base64?: string;
  filename?: string;
  mime?: string;
}

export const MAX_OUTGOING_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
  ".webp": "image/webp", ".txt": "text/plain", ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

export const mimeFromName = (name: string): string => MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream";

/** Recognises the real type from the first bytes, so a renamed file cannot pretend to be a picture. */
export function sniffMime(bytes: Uint8Array): string | null {
  const head = (n: number) => [...bytes.slice(0, n)];
  const starts = (sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && String.fromCharCode(...head(12).slice(8)) === "WEBP") return "image/webp";
  if (starts([0x25, 0x50, 0x44, 0x46])) return "application/pdf";
  if (starts([0x50, 0x4b, 0x03, 0x04])) return "application/zip";
  if (starts([0xd0, 0xcf, 0x11, 0xe0])) return "application/msword";
  return null;
}

const SAFE_NAME = /^[\p{L}\p{N} ._()+-]{1,120}$/u;

export function cleanFilename(name: string, mime: string): string {
  const base = basename(name || "").replace(/[\u0000-\u001f/\\]/g, "").trim();
  if (base && SAFE_NAME.test(base)) return base;
  const ext = Object.entries(MIME_BY_EXT).find(([, m]) => m === mime)?.[0] ?? "";
  return `datei${ext}`;
}

export function documentsDir(dataDir = process.env.DATA_DIR || "./data"): string {
  return resolve(dataDir, "documents");
}

export async function listDocuments(dir = documentsDir()): Promise<{ name: string; size: number; mime: string; modified: string }[]> {
  let names: string[];
  try { names = await readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    const info = await stat(join(dir, name)).catch(() => null);
    if (!info?.isFile()) continue;
    out.push({ name, size: info.size, mime: mimeFromName(name), modified: info.mtime.toISOString() });
  }
  return out;
}

export interface ResolveDeps {
  documentsDir?: string;
  attachment?: (id: number) => Promise<{ bytes: Uint8Array; mime: string; filename: string }>;
}

function decodeBase64(text: string): Uint8Array {
  const cleaned = text.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) throw new Error("base64 is not valid base64.");
  return new Uint8Array(Buffer.from(cleaned, "base64"));
}

export async function resolveFiles(sources: FileSource[], deps: ResolveDeps = {}): Promise<OutgoingFile[]> {
  const out: OutgoingFile[] = [];
  for (const source of sources) {
    let bytes: Uint8Array;
    let filename: string;
    let declared: string | undefined = source.mime;
    const kinds = [source.document !== undefined, source.attachment_id !== undefined, source.base64 !== undefined].filter(Boolean).length;
    if (kinds !== 1) throw new Error("Each attachment needs exactly one of document, attachment_id or base64.");
    if (source.document !== undefined) {
      const dir = deps.documentsDir ?? documentsDir();
      const name = basename(source.document);
      if (name !== source.document || name.startsWith(".")) throw new Error("document must be a plain file name from list_documents.");
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new Error(`No document named ${name}. Call list_documents.`);
      if (info.size > MAX_OUTGOING_BYTES) throw new Error(`${name} is larger than 10 MB.`);
      bytes = new Uint8Array(await readFile(path));
      filename = name;
      declared ??= mimeFromName(name);
    } else if (source.attachment_id !== undefined) {
      if (!deps.attachment) throw new Error("Forwarding attachments is not available.");
      const file = await deps.attachment(source.attachment_id);
      bytes = file.bytes;
      filename = source.filename ?? file.filename;
      declared ??= file.mime;
    } else {
      bytes = decodeBase64(source.base64!);
      filename = source.filename ?? "datei";
      declared ??= mimeFromName(filename);
    }
    if (!bytes.byteLength) throw new Error(`${filename} is empty.`);
    if (bytes.byteLength > MAX_OUTGOING_BYTES) throw new Error(`${filename} is larger than 10 MB.`);
    const sniffed = sniffMime(bytes);
    let mime = declared || "application/octet-stream";
    if (sniffed && sniffed !== "application/zip" && sniffed !== "application/msword") mime = sniffed;
    else if (mime.startsWith("image/") || mime === "application/pdf") {
      throw new Error(`${filename} does not look like ${mime}.`);
    }
    out.push({ bytes, mime, filename: cleanFilename(filename, mime) });
  }
  return out;
}

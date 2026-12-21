import { sniffMime } from "../outgoing";

export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export interface FileDescription {
  kind: "image" | "pdf" | "text" | "other";
  mime: string;
  image?: string;
  text?: string;
  truncated?: boolean;
  note?: string;
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(pdf, { mergePages: false });
  return (Array.isArray(text) ? text : [text]).map((page, index) => `--- Seite ${index + 1} ---\n${page.trim()}`).join("\n\n");
}

/** Turns a downloaded file into something a model can read: an inline image or extracted text. */
export async function describeFile(bytes: Uint8Array, declaredMime: string, filename: string, maxChars = 30_000): Promise<FileDescription> {
  const mime = sniffMime(bytes) ?? (declaredMime || "application/octet-stream");
  if (IMAGE_MIMES.has(mime)) {
    if (bytes.byteLength > MAX_INLINE_IMAGE_BYTES) return { kind: "image", mime, note: "Picture is larger than 5 MB; use the download link." };
    return { kind: "image", mime, image: Buffer.from(bytes).toString("base64") };
  }
  if (mime === "application/pdf") {
    try {
      const text = await pdfText(bytes);
      const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
      const empty = clean.replace(/--- Seite \d+ ---/g, "").trim().length < 20;
      return {
        kind: "pdf", mime, text: clean.slice(0, maxChars), truncated: clean.length > maxChars,
        ...(empty ? { note: "The PDF has (almost) no text layer – it is probably a scan. Use the download link to look at it." } : {}),
      };
    } catch {
      return { kind: "pdf", mime, note: "The PDF could not be read (damaged or encrypted); use the download link." };
    }
  }
  if (mime.startsWith("text/") || /\.(txt|csv|md)$/i.test(filename)) {
    const text = new TextDecoder("utf-8").decode(bytes);
    return { kind: "text", mime, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }
  return { kind: "other", mime, note: "This file type cannot be shown inline; use the download link." };
}

import { afterEach, expect, test, vi } from "vitest";
import { AccountService } from "../src/accounts";
import { isIs24UploadUrl, type OutgoingFile } from "../src/accountSites";
import { describeFile } from "../src/files/describe";
import { resolveFiles, sniffMime } from "../src/outgoing";
import { seal } from "../src/vault";
import { fakeJwt, memoryIndex, memoryStorage, scriptedFetch } from "./helpers/memory";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECRET = "k".repeat(40);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode("%PDF-1.4\n%fake");
const jpeg: OutgoingFile = { bytes: JPEG, mime: "image/jpeg", filename: "wohnung.jpg" };
const pdf: OutgoingFile = { bytes: PDF, mime: "application/pdf", filename: "schufa.pdf" };

async function service(site: "kleinanzeigen" | "immoscout", answers: Parameters<typeof scriptedFetch>[0]) {
  const storage = memoryStorage();
  if (site === "kleinanzeigen") {
    await storage.put("vault:kleinanzeigen", await seal(SECRET, "me", "kleinanzeigen", {
      access_token: fakeJwt({ exp: 9_999_999_999 }), refresh_token: "r", user_id: "777", expires_at: 9_999_999_999,
    }));
  } else {
    await storage.put("vault:immoscout", await seal(SECRET, "me", "immoscout", { cookies: "SSO=web; IS24VisitId=v", sso_cookies: "", user_id: "", saved_at: "x" }));
  }
  const { fetcher, calls } = scriptedFetch(answers);
  return { calls, service: new AccountService({ storage, index: memoryIndex(), label: "me", secret: SECRET, fetcher, now: () => 5_000_000_000 }) };
}

afterEach(() => vi.unstubAllGlobals());

test("Kleinanzeigen sends pictures as a multipart form with the text as JSON part", async () => {
  const { service: s, calls } = await service("kleinanzeigen", () => ({ json: {} }));
  const sent = await s.replyWithFiles("kleinanzeigen", "abc:1", "Hier die Fotos", [jpeg], true);
  expect(sent).toMatchObject({ sent: true, attachments: [{ filename: "wohnung.jpg", mime: "image/jpeg" }] });
  expect(calls).toHaveLength(1);
  expect(calls[0].method).toBe("POST");
  expect(calls[0].url).toMatch(/\/messagebox\/api\/users\/777\/conversations\/abc%3A1\?warnPhoneNumber=false/);
  const form = calls[0].body as unknown as FormData;
  expect(form).toBeInstanceOf(FormData);
  const picture = form.get("attachment") as File;
  expect(picture.type).toBe("image/jpeg");
  expect(new Uint8Array(await picture.arrayBuffer())).toEqual(JPEG);
  expect(JSON.parse(await (form.get("message") as Blob).text())).toEqual({ message: "Hier die Fotos" });
  expect(calls[0].headers["Content-Type"]).toBeUndefined();
});

test("Kleinanzeigen refuses non-pictures before anything is sent or counted", async () => {
  const { service: s, calls } = await service("kleinanzeigen", () => ({ json: {} }));
  await expect(s.replyWithFiles("kleinanzeigen", "abc:1", "Schufa anbei", [pdf], true)).rejects.toThrow(/only accepts pictures/);
  expect(calls).toHaveLength(0);
  // the same text can still be sent afterwards (no duplicate lock)
  await s.replyWithFiles("kleinanzeigen", "abc:1", "Schufa anbei", [jpeg], true);
});

test("WG-Gesucht file sending is refused clearly", async () => {
  const { service: s } = await service("kleinanzeigen", () => ({ json: {} }));
  expect(() => s.checkOutgoingFiles("wggesucht", [jpeg])).toThrow(/not supported yet/);
});

test("ImmoScout24 uploads each file to the pre-signed link and sends the upload ids", async () => {
  const upload = "https://comm-service-bucket.s3.eu-central-1.amazonaws.com/u/1?X-Amz-Signature=abc";
  const { service: s, calls } = await service("immoscout", (call) => {
    if (call.method === "GET") return { json: { conversations: [] }, headers: { "x-xsrf-communication-mgr-token": "tok" } };
    if (call.url.endsWith("/nachrichten-manager/api/attachments")) return { json: { id: "up-1", uploadUrl: upload } };
    return { status: 201, json: { id: "m1" } };
  });
  const puts: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => { puts.push({ url, init }); return new Response("", { status: 200 }); });
  await s.replyWithFiles("immoscout", "abc-123", "Unterlagen anbei", [pdf], true);
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts[0].url).toBe("https://www.immobilienscout24.de/nachrichten-manager/api/attachments");
  expect(posts[0].body).toEqual({ contentLength: PDF.byteLength, mimeType: "application/pdf", originalFileName: "schufa.pdf" });
  expect(posts[0].headers["x-xsrf-communication-mgr-token"]).toBe("tok");
  expect(puts).toHaveLength(1);
  expect(puts[0].url).toBe(upload);
  expect(puts[0].init.method).toBe("PUT");
  expect((puts[0].init.headers as Record<string, string>)["x-amz-server-side-encryption"]).toBe("AES256");
  expect(posts[1].url).toBe("https://www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations/abc-123/messages?type=CONVERSATION");
  expect(posts[1].body).toEqual({ message: "Unterlagen anbei", uploadIds: ["up-1"] });
});

test("ImmoScout24 never uploads to a link outside S3", async () => {
  expect(isIs24UploadUrl("https://evil.example.com/?X-Amz-Signature=a")).toBe(false);
  expect(isIs24UploadUrl("http://b.s3.eu-central-1.amazonaws.com/x?X-Amz-Signature=a")).toBe(false);
  expect(isIs24UploadUrl("https://b.s3.eu-central-1.amazonaws.com/x?X-Amz-Signature=a")).toBe(true);
  const { service: s } = await service("immoscout", (call) => call.method === "GET"
    ? { json: {}, headers: { "x-xsrf-communication-mgr-token": "tok" } }
    : { json: { id: "up-1", uploadUrl: "https://evil.example.com/x?X-Amz-Signature=a" } });
  await expect(s.replyWithFiles("immoscout", "abc-123", "x", [pdf], true)).rejects.toThrow(/upload link/);
});

test("file sources: documents folder, base64 and type sniffing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-"));
  writeFileSync(join(dir, "Schufa 2026.pdf"), PDF);
  writeFileSync(join(dir, "fake.jpg"), new TextEncoder().encode("not a picture"));
  const [doc] = await resolveFiles([{ document: "Schufa 2026.pdf" }], { documentsDir: dir });
  expect(doc).toMatchObject({ filename: "Schufa 2026.pdf", mime: "application/pdf" });
  await expect(resolveFiles([{ document: "../etc/passwd" }], { documentsDir: dir })).rejects.toThrow(/plain file name/);
  await expect(resolveFiles([{ document: "fake.jpg" }], { documentsDir: dir })).rejects.toThrow(/does not look like/);
  const [b64] = await resolveFiles([{ base64: Buffer.from(JPEG).toString("base64"), filename: "foto.png" }]);
  expect(b64.mime).toBe("image/jpeg"); // content wins over the name
  await expect(resolveFiles([{ document: "a", base64: "AA==" }], { documentsDir: dir })).rejects.toThrow(/exactly one/);
  expect(sniffMime(PDF)).toBe("application/pdf");
});

test("describeFile returns pictures inline and text for text files", async () => {
  const picture = await describeFile(JPEG, "application/octet-stream", "x.bin");
  expect(picture).toMatchObject({ kind: "image", mime: "image/jpeg", image: Buffer.from(JPEG).toString("base64") });
  const text = await describeFile(new TextEncoder().encode("Hallo Welt"), "text/plain", "a.txt", 5);
  expect(text).toMatchObject({ kind: "text", text: "Hallo", truncated: true });
  const broken = await describeFile(PDF, "application/pdf", "s.pdf");
  expect(broken.kind).toBe("pdf");
});

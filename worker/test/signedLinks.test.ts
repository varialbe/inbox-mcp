import { expect, test } from "vitest";
import { FileVault, handleDownload, safeFilename } from "../src/files/signedLinks";
import { fakeD1 } from "./helpers/d1";
const createD1 = () => fakeD1().db;

const secret = "0".repeat(64);

test("a stored file downloads once, encrypted at rest, then 404", async () => {
  const db = createD1();
  const vault = new FileVault({ db, secret, baseUrl: "https://inbox.example/" });
  const stored = await vault.put(new TextEncoder().encode("hello"), "application/pdf", "../Schufa Auskunft.pdf");
  expect(stored.url).toMatch(/^https:\/\/inbox\.example\/dl\/[A-Za-z0-9_-]{43}$/);
  expect(stored.filename).toBe("Schufa Auskunft.pdf");
  const raw = await db.prepare("SELECT data FROM files").first<{ data: Uint8Array }>();
  expect(new TextDecoder().decode(raw!.data)).not.toContain("hello");
  const url = new URL(stored.url);
  const first = await handleDownload(new Request(url), url, vault);
  expect(first.status).toBe(200);
  expect(first.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(first.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  expect(await first.text()).toBe("hello");
  expect((await handleDownload(new Request(url), url, vault)).status).toBe(404);
});

test("links expire, images are inline, html never is", async () => {
  let now = 1_000_000;
  const db = createD1();
  const vault = new FileVault({ db, secret, baseUrl: "https://inbox.example", now: () => now });
  const png = await vault.put(new Uint8Array([137, 80, 78, 71]), "image/png", "shot.png", 300, 2);
  const html = await vault.put(new TextEncoder().encode("<script>alert(1)</script>"), "text/html", "x.html");
  const pngUrl = new URL(png.url);
  const img = await handleDownload(new Request(pngUrl), pngUrl, vault);
  expect(img.headers.get("Content-Disposition")).toMatch(/^inline;/);
  expect(img.headers.get("Content-Type")).toBe("image/png");
  const htmlUrl = new URL(html.url);
  const page = await handleDownload(new Request(htmlUrl), htmlUrl, vault);
  expect(page.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(page.headers.get("Content-Security-Policy")).toContain("sandbox");
  now += 301_000;
  expect((await handleDownload(new Request(pngUrl), pngUrl, vault)).status).toBe(404);
});

test("bad tokens and methods are refused; filenames are sanitised", async () => {
  const vault = new FileVault({ db: createD1(), secret, baseUrl: "https://inbox.example" });
  const bad = new URL("https://inbox.example/dl/short");
  expect((await handleDownload(new Request(bad), bad, vault)).status).toBe(404);
  expect((await handleDownload(new Request(bad, { method: "POST" }), bad, vault)).status).toBe(405);
  expect(safeFilename('a"b;\nc.pdf')).toBe("abc.pdf");
  expect(safeFilename("")).toBe("file");
});

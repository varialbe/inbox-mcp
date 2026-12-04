import { expect, test } from "vitest";
import { isPlatformUrl } from "../src/browser/contract";

test("only https platform URLs pass", () => {
  for (const ok of ["https://www.wg-gesucht.de/nachrichten.html", "https://kleinanzeigen.de/", "https://sso.immobilienscout24.de/x"]) expect(isPlatformUrl(ok)).toBe(true);
  for (const bad of ["http://www.wg-gesucht.de/", "https://evilwg-gesucht.de/", "https://wg-gesucht.de.evil.com/", "https://u:p@kleinanzeigen.de/",
    "https://kleinanzeigen.de:8443/", "javascript:alert(1)", "file:///etc/passwd", "https://accounts.google.com/"]) expect(isPlatformUrl(bad)).toBe(false);
});

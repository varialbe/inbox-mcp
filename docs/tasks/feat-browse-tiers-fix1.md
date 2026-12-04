# Task E1 – Review-Fixes Runde 1 (feat/browse-tiers)

1. **Kein automatischer Fallback für schreibende Requests** (`src/tiers.ts`):
   - Fallback auf die nächste Stufe nur bei GET bzw. HEAD. Nicht-GET wird genau einmal über die erste konfigurierte Stufe ausgeführt, das Ergebnis wird unverändert zurückgegeben.
   - Grund: ImmoScout liefert beim echten Senden 500, also würde ein Retry über eine andere Stufe doppelt senden.
   - Test dazu.
2. **Kein Fehlalarm bei JSON** (`isTierBlock`):
   - JSON-Antworten gelten nur bei Status 403 bzw. 429 als Blockade, oder wenn sie eindeutig WAF-förmig sind (z. B. Top-Level-Keys von AWS WAF bzw. Datadome; konservativ, mit Test).
   - **Niemals** den JSON-Body nach Wörtern wie captcha oder Roboter durchsuchen, denn Nachrichtentexte sind Fremdinhalt.
   - HTML: Challenge-Muster nur im `<title>` bzw. in bekannten Challenge-Markern prüfen, nicht im ganzen Body.
   - Test: Ein Thread-JSON mit einer Nachricht „Bitte Captcha lösen, ich bin kein Roboter“ ist **kein** Block.
3. **Browser hängt nicht im Login-Modus:**
   - `isBusy` ist nur true, solange eine **gültige Login-Session** (`login_sessions`, nicht abgelaufen) existiert **und** der Browser im Modus `login` ist.
   - Ist der Browser im Modus `login`, aber keine Login-Session mehr gültig: beim nächsten browse- bzw. Stufe-2-Aufruf automatisch auf `service` umschalten, zusätzlich periodisch (z. B. alle 5 min im Node-Scheduler).
   - Tests mit Fake-Clock.
4. **Browser-Fetcher** (`src/browser/fetcher.ts`):
   - Bodies: `string`, `URLSearchParams`, `FormData` (zu `multipart` bzw. `urlencoded` serialisieren und den Content-Type korrekt setzen), `ArrayBuffer`/`Uint8Array` (base64 übertragen). Andere Typen führen zu einem **Fehler, nicht stillem Verwerfen**.
   - `redirect: "manual"` in `fetch` liefert im Browser eine opaque Redirect-Antwort mit Status 0. Entweder `redirect: "follow"` und danach prüfen, dass die finale `response.url` eine Plattform-URL ist, oder den Status-0-Fall sauber als Fehler melden. Kein `new Response(..., {status: 0})`.
   - Auch die Hilfsseite, die der Fetcher öffnet, bekommt `page.route` mit derselben Read-only-Logik (`shouldAllowRequest`). Ausnahme ist genau der eigene, explizit freigegebene Schreib-Request (gleiche URL und Methode, nur wenn `allowWrite`).
   - Statt der Startseite bevorzugt eine leichte Seite der Plattform öffnen (z. B. `robots.txt` des jeweiligen Hosts), damit kein Tracking feuert und keine großen Seiten geladen werden.
5. `shouldAllowRequest`: Die doppelte Prüfung `isPlatformUrl` vereinfachen und mit einem Kommentar dokumentieren, dass Drittanbieter-Ressourcen (CDNs, Tracking, Consent) bewusst blockiert werden.

`npm test`, `npm run typecheck` und `npm run build` grün. Nicht committen.

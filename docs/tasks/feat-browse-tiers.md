# Task E1 – feat/browse-tiers (Codex Luna)

Ziel: der eingeloggte Chrome (Browser-Container, CDP über `BROWSER_CDP_URL`, Default `http://browser-internal:9222`) wird nutzbar für (a) das MCP-Tool `browse` und (b) eine **zweite Zugriffsstufe** („browser“), wenn direkte HTTP-Calls der Adapter blockiert werden. Dazu kommt die Stufen-Konfiguration mit automatischem Fallback.

## Umsetzen
1. **Browser-Modus im Normalbetrieb = `service`** (CDP an, nur intern). Heute schaltet `/login/harvest` nach der Übernahme zurück auf `login`. Neu:
   - Login-Seite öffnen bzw. „Login-Seite öffnen“ schaltet auf `login` (CDP aus, Google-sicher).
   - Harvest schaltet auf `service` und **bleibt** dort.
   - Beim Server-Start, falls keine Login-Session aktiv ist: `service`.
   - Während `login` aktiv ist, schlagen browse und Stufe 2 mit `BrowserBusy` („Login läuft gerade“) fehl.
   - Dateien: `src/login/handler.ts`, `src/login/cookies.ts` (minimal ändern), `src/node/main.ts`.
2. **`src/browser/core.ts`** implementiert `BrowseCore` aus `src/browser/contract.ts` (Vertrag nicht ändern):
   - `playwright-core` `chromium.connectOverCDP`, `browser.contexts()[0]`, pro Aufruf ein neuer Tab, danach Tab schließen, `browser.close()` **nie** aufrufen.
   - Verbindungen wiederverwenden und bei Abbruch neu verbinden.
   - **Read-only-Durchsetzung per `page.route('**/*')`:**
     - Nicht-GET bzw. HEAD-Requests an Plattform-Domains werden abgebrochen. (Hinweis: Viele Seiten machen Tracking-POSTs; die brechen wir einfach ab.)
     - Top-Level-Navigation (Main-Frame) nur zu `isPlatformUrl`.
     - Downloads blockieren (`acceptDownloads` existiert im bestehenden Kontext nicht, also das Download-Event abfangen und abbrechen).
     - Kein `page.evaluate` mit Fremd-Input.
   - Text: sichtbarer Text (innerText von body), Whitespace komprimiert, auf 20 000 Zeichen gekürzt. Links: nur Plattform-Links, maximal 200.
   - Timeouts: Navigation 25 s, gesamt 40 s.
   - Pro Plattform-Domain höchstens 1 Navigation alle 3 s (gemeinsamer Limiter mit Stufe 2).
3. **MCP-Tool `browse(url, screenshot?=true)`:**
   - `isPlatformUrl` vor und nach der Navigation prüfen.
   - Rückgabe: finale URL, Titel, Text als `untrusted_content`, Links und Screenshot als signierter Link über `FileVault` (`src/files/signedLinks.ts`, PNG, 5 min). Zusätzlich optional ein kleines Inline-Image-Content (JPEG höchstens ca. 60 KB, verkleinert), weil ChatGPT große Bilder oft nicht anzeigt.
   - Annotations `readOnlyHint: true, openWorldHint: false`. Beschreibung: „nur lesen, keine Formulare, keine Klicks auf Senden/Löschen/Bewerben“.
4. **Stufe 2 „browser“ als Fetcher:**
   - `src/browser/fetcher.ts` liefert einen `Fetcher` (Typ aus `src/accountSites.ts`), der einen Request **im Seitenkontext** der Plattform ausführt: einen Tab auf `https://<host>/` (oder eine leichte Seite der Plattform) öffnen, dann `page.evaluate` mit `fetch(url, {method, headers, body, credentials:"include"})`. Der URL und die Init-Daten kommen aus **unserem** Code, nicht aus Seiteninhalt.
   - Antwort als Web-`Response` zurückgeben.
   - Nur `isPlatformUrl`. Methoden: GET immer; POST, PUT, PATCH und DELETE **nur**, wenn der Aufrufer explizit `allowWrite` setzt (nur der Write-Guard-Pfad darf das).
5. **Stufen-Konfiguration `src/tiers.ts`:**
   - `TIERS_<PLATFORM>`, z. B. `TIERS_IMMOSCOUT=api,browser` (Default für alle Plattformen `api,browser`; `agent` kommt in Task E2 dazu und wird hier nur als bekannter Wert akzeptiert und übersprungen).
   - `AccountService` bekommt einen Fetcher, der zuerst `api` (normales fetch) versucht und bei Blockade-Signalen automatisch die nächste Stufe nimmt. Blockade-Signale: 403 oder 429, HTML-Challenge statt JSON, bekannte Bot-Seiten wie AWS-WAF-Challenge, `reese84`, Datadome, ImmoScout-Roboter-Seite, Captcha; flatsearch erkennt einiges davon schon in `src/web.ts` (`SiteError`), wiederverwenden.
   - Die genutzte Stufe wird im Tool-Ergebnis als `source_tier` gemeldet und pro Plattform in `session_status` sichtbar.
6. Tests: Fakes für Playwright bzw. CDP (kein echter Browser in Unit-Tests), Route-Blocking-Logik als reine Funktion testbar machen (`shouldAllowRequest(method, url, isMainFrameNavigation)`), Fallback-Kette, Busy-Zustand im Login-Modus, Limiter.

## Akzeptanz
- `cd worker && npm test && npm run typecheck && npm run build` grün. **Nicht committen**, Claude committet.
- Claude testet danach live gegen den Browser-Container.

Nicht anfassen: `src/browser/contract.ts`, `src/files/signedLinks.ts`, `src/oauth.ts`, `src/owner.ts`, Cache- und Sync-Dateien aus Task D (`src/cache/**`, Migration 0007).

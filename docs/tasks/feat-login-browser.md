# Task C – feat/login-browser (Gemini Hydrogen)

Ziel: Der Owner loggt sich über einen **Einmal-Link** in einem **echten, nicht automatisierten Google Chrome auf dem Server** (per noVNC im eigenen Browser bedient) bei WG-Gesucht, Kleinanzeigen und ImmoScout24 ein, auch mit „Mit Google anmelden“, 2FA und Captchas. Danach übernimmt der Server die Cookies in den bestehenden verschlüsselten Vault (`AccountService`). Das ersetzt den Cookie-Upload per EditThisCookie.

## Hintergrund (recherchiert)
- Google blockt Logins in automatisierten Browsern (`navigator.webdriver`, `--enable-automation`, angehängtes CDP, Headless).
- Deshalb läuft der **Login ohne Debug-Port**: Google Chrome stable, sichtbares Fenster unter Xvfb, eigenes `--user-data-dir`, `--password-store=basic`, keine Automationsflags.
- **Erst danach** wird Chrome mit `--remote-debugging-port=9222` neu gestartet (ab Chrome 136 nur mit eigenem `--user-data-dir` erlaubt) und die Cookies per CDP gelesen.
- CDP heißt vollen Account-Zugriff: Port 9222 und noVNC **nie** veröffentlichen, nur im internen Docker-Netz.

## Umsetzen
1. **Browser-Container `docker/browser/`**:
   - Fertige Bausteine wiederverwenden. Entweder ein bestehendes Image (z. B. `lscr.io/linuxserver/chrome`), **wenn** sich damit Chrome-Flags, Neustarts und ein nur-intern erreichbarer, TCP/WebSocket-basierter Viewer sauber umsetzen lassen; dabei kein Root-Terminal im Viewer. Oder ein schlankes Image auf `debian:stable-slim` mit `google-chrome-stable` (offizielles Google-Repo), `xvfb`, `x11vnc`, `novnc` und `websockify` aus Debian, Fenstermanager z. B. `openbox`. **Begründe die Wahl kurz im README.**
   - Persistentes Profil-Volume `/profile`. `/dev/shm` ausreichend groß (`shm_size: 1gb`). Non-root-User. Feste Bildschirmgröße 1280×900. Deutsche Locale und Zeitzone Europe/Berlin.
   - **Control-API im Container** (kleines HTTP auf Port 7000, nur internes Netz, Shared-Secret-Header `X-Control-Token` aus env):
     - `POST /mode {"mode":"login"|"service"}` startet Chrome neu, **login = ohne** Remote-Debugging, **service = mit** `--remote-debugging-port=9222`, nur im internen Netz erreichbar (falls Chrome nur an localhost bindet: socat-Weiterleitung).
     - `GET /status` liefert Modus, Chrome-PID und Uptime.
     - `POST /open {"url":…}` öffnet eine URL in Chrome (z. B. per `xdotool` im Container oder über einen neuen Chrome-Aufruf mit derselben Profil-Instanz). Nur URLs der drei Plattformen sowie `accounts.google.com` erlaubt.
   - noVNC/websockify auf Port 6080 im internen Netz, VNC ohne eigenes Passwort, weil das Gate im mcp-server sitzt; x11vnc nur auf localhost.
2. **Server-Seite `worker/src/login/`**, Node, kein Cloudflare. Task A portiert parallel auf Node; schreib deinen Code so, dass er mit Web-Standard-`Request`/`Response` und injizierten Abhängigkeiten funktioniert.
   - **Einmal-Links:** `mintLoginLink()` erzeugt 32 Byte Zufall (base64url) und speichert nur den SHA-256-Hash mit Ablauf 15 min. URL `${PUBLIC_BASE_URL}/login/<token>`. Beim ersten erfolgreichen Owner-Login wird der Link verbraucht.
   - **Gate:** `GET /login/<token>` zeigt ein Formular (Passwort und TOTP), das per `verifyOwnerLogin()` aus `src/owner.ts` geprüft wird (Vertrag, nicht ändern; Task B implementiert ihn). Danach gibt es ein Session-Cookie `inbox_login` (HttpOnly, Secure, SameSite=Strict, Path=/login, 30 min, gehashte Session-ID serverseitig), und der Link ist verbraucht. Fehlversuche laufen über den bestehenden Throttle.
   - **Login-Seite** (nur mit gültiger Session):
     - Eingebetteter noVNC-Viewer. Die noVNC-Assets werden selbst ausgeliefert, kein CDN. Strikte CSP, die nur eigene Skripte erlaubt.
     - Pro Plattform ein Button „Login-Seite öffnen“ (ruft `/open` auf), Status ✅/❌ und Button „Fertig – Sitzungen übernehmen“.
     - Die WebSocket-Verbindung von noVNC geht an `/login/vnc` (mcp-server prüft das Session-Cookie und proxyt den WebSocket zu `browser:6080`).
   - **Übernahme:**
     1. `/mode service`.
     2. Mit `playwright-core` `chromium.connectOverCDP("http://browser:9222")`, `browser.contexts()[0].cookies()` für die drei Domains lesen (inklusive `sso.immobilienscout24.de`). **Niemals** `browser.close()` auf dem User-Browser aufrufen, nur `disconnect`.
     3. Die Cookies in **dasselbe Format** bringen, das der bestehende Upload-Pfad in `src/setup.ts` erwartet, und die vorhandene Speicherlogik wiederverwenden (`saveKa`, `saveWg`, `saveIs24`, `kaStateFromImport` usw.). Bot-Schutz-Cookies (`aws-waf-token`, `reese84`, `datadome`) werden wie bisher nicht übernommen.
     4. Danach `accountStatus()` pro Plattform und Anzeige ✅/❌.
   - **Benachrichtigung `src/notify/telegram.ts`:** `TELEGRAM_BOT_TOKEN` und `TELEGRAM_CHAT_ID` aus env. Wenn der Keepalive (bestehender `keepAlive()` in `accounts.ts`) bei einer Plattform `ended` meldet, wird ein neuer Login-Link erzeugt und per Telegram geschickt (pro Plattform höchstens alle 6 h). Text auf Deutsch, kurz, enthält den Link.
   - **MCP-Tool `create_login_link`** (registriert in `src/accountTools.ts`): `account_login` gibt künftig diesen Link zurück statt der EditThisCookie-Anleitung. Die Anleitung im Tool-Text anpassen.
   - **CLI:** `npm run login-link` gibt einen neuen Link aus.
   - **`session_status`-Tool:** liefert pro Plattform gültig ja/nein, Prüfzeitpunkt, Ablauf (wenn bekannt) und Erneuerungsmethode. Kann `account_status` erweitern bzw. darauf aufbauen.
3. **Compose:** Ergänze `docker-compose.yml` (Task A legt die Datei an; falls sie noch fehlt, leg sie mit Service `browser` an, sie wird beim Merge zusammengeführt).
   - Service `browser` im Netz `internal` (`internal: true`) **plus** Netz `egress` für den Internetzugang von Chrome.
   - Keine `ports:` für 9222 bzw. 6080 bzw. 7000. Profil-Volume `./data/browser-profile:/profile`.

## Akzeptanz
- `npm test` und `npm run typecheck` grün. Neue Tests decken ab:
  - Link-Minting, Ablauf und Einmaligkeit.
  - Gate mit gemocktem `verifyOwnerLogin`, Session-Cookie, Throttle.
  - Cookie-Konvertierung CDP → Setup-Format mit anonymisierten Fake-Cookies für alle drei Plattformen, inklusive Ausfiltern der Bot-Schutz-Cookies.
  - Proxy-Gate: WebSocket ohne Cookie wird abgelehnt.
  - Telegram-Throttle mit gemocktem `fetch`.
- `sg docker -c "docker compose build browser"` baut. Ein lokaler Smoke-Test (Skript `scripts/browser-smoke.sh`):
  1. Container starten, `/mode login`.
  2. Prüfen, dass 9222 **nicht** antwortet.
  3. `/mode service`.
  4. Prüfen, dass `http://browser:9222/json/version` antwortet.
  5. `/open https://www.wg-gesucht.de/` → 200 (der Aufruf öffnet nur die Seite, kein Login, keine weiteren Requests).
- README-Abschnitt „Login per Remote-Browser“.

Nicht anfassen: `src/owner.ts`, `src/oauth.ts`, `src/node/**`, außer der Datei `docker-compose.yml` wie oben beschrieben.

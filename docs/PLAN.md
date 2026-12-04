# inbox-mcp – Plan v2 (2026-12-04, freigegeben)

## 0. Entscheidungen (mit dem Owner abgestimmt)
- **Basis: Fork von [alwinpaul1/flatsearch](https://github.com/alwinpaul1/flatsearch)** als `upstream`-Remote (Push dort deaktiviert).
  - flatsearch kann bereits Postfach lesen und senden auf allen drei Plattformen, MCP-OAuth (DCR, PKCE), AES-GCM-Vault, Throttle, Guard und Tests gegen Prompt-Injection. Es hat 270 Tests.
  - **Damit wechseln wir auf TypeScript statt Python.** Das Rad wird nicht neu erfunden, Upstream-Fixes holen wir per Pull bzw. Cherry-Pick.
  - Hinweis: flatsearch hat keine Lizenzdatei. Der Fork ist rein privat und wird nicht weitergegeben.
- **Laufzeit:** Node.js im Docker auf dem VPS statt Cloudflare Worker. D1, Durable-Object-Storage mit Alarm und KV werden durch dünne Shims über SQLite (`node:sqlite`) ersetzt.
- **Login:** statt Cookie-Upload per EditThisCookie ein **Remote-Chrome mit noVNC**. Nach dem Login übernimmt der Server die Cookies per CDP in den bestehenden Vault.
- **Owner-Auth:** Passwort plus TOTP, für OAuth-`/authorize` **und** für die Login-Seite. Das Invite-System von flatsearch wird abgeschaltet: es gibt nur einen Nutzer.
- **ChatGPT Plus:** wird als ChatGPT-Plugin gebaut. Schreib-Tools gehen dort vermutlich nicht, `send_message` (= `reply_to_conversation`) also nur in Claude. Registriert wird es trotzdem; falls Plus es doch erlaubt, funktioniert es.
- **Benachrichtigungen:** Telegram über den bestehenden Bot.
- **Mitschnitte:** HAR-Aufzeichnung per CDP im VPS-Browser durch Claude, die Freigabe des Owners liegt vor.
- **Weitere Wiederverwendung:**
  - Browser-Container auf Basis eines fertigen Images (linuxserver/chrome oder kasmweb/chrome) statt Eigenbau.
  - Kleinanzeigen-Anhänge nach `bostrot/mautrix-kleinanzeigen` (Apache-2.0).

## 1. Was neu dazukommt (gegenüber flatsearch)

| Bereich | Neu |
|---|---|
| Laufzeit | Node-Entry, SQLite-Shims für D1, DO-Storage und KV, Scheduler statt DO-Alarm, Dockerfile, docker-compose |
| Auth | Owner-Login mit Passwort und TOTP statt Invite-Code, CIMD-Support (ChatGPT), `iss` in der Authorize-Response, Redirect-Allowlist für ChatGPT und Claude |
| Login | Browser-Container (Chrome, noVNC), Modus login (kein CDP) bzw. service (CDP intern), Einmal-Login-Links (15 min), Auth-Gate für noVNC, Cookie-Übernahme per CDP, Status ✅/❌, Telegram-Benachrichtigung mit neuem Link |
| Lesen | lokaler Cache für Konversationen und Nachrichten mit FTS5 (`search_messages`), Filter unread/since/platform, Hintergrund-Sync mit Jitter und Backoff, `sync_now`, `session_status` |
| Anhänge | `list_attachments` und `get_attachment` mit kurzlebigen signierten Links (5 min, einmalig) |
| Browse | `browse(url)`: nur die drei Domains, nur GET, Text plus Screenshot-Link |
| Agent-Fallback | Runner-Container mit Codex und agy, eigener safe-browse-MCP (nur navigate, read und follow_link), Squid-Allowlist, JSON-Schema, Timeout |
| Write-Guard | `WRITE_ENABLED=false` als Default: Antworten und Erstkontakt laufen dann nur als Dry-Run, Audit-Log |
| Härtung | gitleaks als Pre-Commit-Hook, `.env.example`, `untrusted_content`-Kapselung prüfen |

Such- und Pendel-Tools (`search_listings`, `commute`) aus flatsearch bleiben als Bonus erhalten.

## 2. Umsetzung (Wellen, je eigener Worktree und Branch, PR nach Review)
- **Welle 1:**
  - **A** `feat/node-runtime` (Luna): Node-Port mit Shims. Alle 270 Tests bleiben grün, Server läuft lokal, Docker-Image.
  - **B** `feat/owner-auth` (Luna): TOTP-Owner-Login, CIMD, `iss`, Invite abschalten, Write-Guard.
  - **C** `feat/login-browser` (Hydrogen): Browser-Container, Modi, CDP-Cookie-Harvest, Login-Seite, Einmal-Links, Telegram.
- **Welle 2:**
  - **D** `feat/cache-sync-attachments` (Luna): Cache, FTS, Sync, Anhänge, signierte Links.
  - **E** `feat/browse-agent` (Hydrogen): `browse`, safe-browse, Agent-Runner, Squid.
- **Welle 3:** Integration, MCP Inspector lokal, README-Checkliste.
- **Danach Stopp-Punkte:** echte Accounts und Mitschnitte, VPS-Deploy, Schreibrechte.

Modelle immer `codex exec -m gpt-6-luna` (high) und `agy --model gemini-4-hydrogen-high`, nie Sol.


## 3. Recherche-Ergebnisse (Kurzfassung, aus Plan v1)

### 1.1 ChatGPT Custom Connectors
- Seit Kurzem heißen sie „Plugins“. Weg: Plugins → **+** → *Add custom MCP server* → öffentliche HTTPS-URL (`…/mcp`). Den Developer Mode muss man laut Hilfe-Seite nicht mehr extra einschalten.
- Transport: **Streamable HTTP** (SSE geht noch, nehmen wir aber nicht).
- **Planabhängig:** Business, Enterprise und Edu bekommen volles MCP inklusive Write-Tools. **Pro bekommt laut OpenAI nur Lese- und Fetch-Tools**, für Plus ist es unklar. Unser `send_message` wäre in ChatGPT also eventuell gar nicht aufrufbar. In Claude funktioniert es auf allen Plänen.
- Ein Tool ohne `readOnlyHint: true` gilt als Write-Tool und braucht einen Bestätigungsklick. `destructiveHint` und `openWorldHint` setzen wir korrekt. Die Durchsetzung passiert trotzdem auf unserem Server.
- **Auth:** OAuth 2.1 mit PKCE S256, Protected Resource Metadata (RFC 9728, mit 401 und `WWW-Authenticate`), AS-Metadata (RFC 8414), `resource`-Parameter (RFC 8707) als Audience und `iss` in der Authorization-Response (RFC 9207).
  - Bei der Client-Registrierung wird CIMD bevorzugt (`client_id = https://chatgpt.com/oauth/client.json`), DCR geht weiterhin.
  - Redirect-URIs: `https://chatgpt.com/connector_platform_oauth_redirect` bzw. `https://chatgpt.com/connector/oauth/{id}` sowie `https://claude.ai/api/mcp/auth_callback`.
- **Python-SDK (v2.3):** bringt nur die Resource-Server-Seite mit (`TokenVerifier`, `AuthSettings`, Metadata und 401 automatisch). Den Authorization Server müssen wir selbst bauen oder extern betreiben.
- **Bilder:** Image-Content-Blöcke werden in ChatGPT laut Community-Berichten unzuverlässig angezeigt, große Bilder scheitern. Deshalb liefern wir Screenshots und Anhänge immer als **kurzlebigen signierten HTTPS-Link** plus kleines Vorschaubild.
- **Prompt Injection:** OpenAI gibt kein festes Format vor. Wir kapseln Fremdtext in eigene Felder (`untrusted_content`), weisen in den Server-`instructions` und Tool-Beschreibungen darauf hin, und kein Tool kann Daten an Dritte schicken.

### 1.2 Interne APIs der Plattformen

Wichtigste Referenz ist [alwinpaul1/flatsearch](https://github.com/alwinpaul1/flatsearch) (`worker/src/accountSites.ts`, aktiv bis 2026-12-03). Das Projekt liest und sendet bereits auf allen drei Plattformen mit eingeloggten Accounts. Dazu kommt [bostrot/mautrix-kleinanzeigen](https://github.com/bostrot/mautrix-kleinanzeigen) für Kleinanzeigen-Anhänge.

| Plattform | Bester Weg mit Browser-Login | Endpunkte (aus Quellcode) | Lücken |
|---|---|---|---|
| **Kleinanzeigen** | Stufe 1: Gateway-API | Token: `GET www.kleinanzeigen.de/m-access-token.json` mit Session-Cookies liefert ein JWT im `Authorization`-Header. Postfach: `gateway.kleinanzeigen.de/messagebox/api/users/{uid}/conversations[?page,size]` und `/{cid}`. Anhänge über die umgeschriebene Gateway-URL. Header `X-ECG-USER-AGENT: messagebox-1` | Form des Attachment-JSONs, Nicht-Bild-Anhänge |
| **ImmoScout24** | Stufe 1: Web-JSON-API | `www.immobilienscout24.de/nachrichten-manager/api/seeker/conversations[?limit]` und `/{id}` mit Session-Cookies. Exposé: `api.mobile.immobilienscout24.de/expose/{id}` | Anhang-Felder und Download-Pfad. WAF (AWS WAF, Imperva, Roboter-Seite) möglich |
| **WG-Gesucht** | Stufe 2: HTML im Browser | `/nachrichten.html`, `/nachricht.html?nachrichten-id=…`. `/api/conversations` liefert mit Web-Cookies 401, braucht also App-Login per Passwort (`POST /api/sessions`, `client_id=wg_mobile_app`), was wir nicht wollen. Anzeige: `GET /api/public/offers/{id}` | Anhänge sind komplett unbekannt (Mitschnitt nötig) |

### 1.3 Remote-Login-Browser und Google SSO
- Google blockt laut eigener Richtlinie Browser mit Automatisierungs-Features. Die wahrscheinlichen Signale sind `navigator.webdriver` bzw. `--enable-automation`, Headless-Modus, ein angehängter CDP-Client und Playwrights Standard-Argumente.
- **Zuverlässiger Ablauf:**
  1. **Google Chrome stable** (nicht Chromium) starten: sichtbares Fenster unter Xvfb, eigenes `--user-data-dir`, `--password-store=basic`, keine Automationsflags.
  2. **Während des Logins kein Debug-Port.**
  3. Nach dem Login Chrome mit `--remote-debugging-port` neu starten (ab Chrome 136 nur mit eigenem `--user-data-dir` erlaubt). Der Port ist nur im internen Docker-Netz erreichbar.
  4. Playwright hängt sich per `connect_over_cdp` an und nutzt `browser.contexts[0]`, nie `browser.close()`.
- **Fernsteuerung:** Xvfb + x11vnc + **noVNC/websockify**. Das läuft komplett über TCP und WebSocket und damit sauber hinter Apache.
  - neko (WebRTC) bräuchte UDP oder TURN.
  - CDP-Screencast-Viewer (browserless, steel) scheiden aus, weil beim Login schon CDP hängt.
  - Für einen gelegentlichen Login reicht noVNC.
- **Datacenter-IP:** Google fragt eher nach 2FA, danach hält die Session in der Regel. Binary, Profil, User-Agent und IP bleiben konstant.
- **CDP-Zugriff ist voller Account-Zugriff.** Port 9222 nie veröffentlichen, nur im internen Netz.

### 1.4 Codex und agy headless
- **Codex:** `codex exec -m gpt-6-luna -c model_reasoning_effort="high" -s read-only --skip-git-repo-check --ephemeral --output-schema schema.json -o out.json "…"`, umschlossen von `timeout`. Auth läuft über ChatGPT-Login (`codex login --device-auth`), **nie API-Key**. Eigener `CODEX_HOME` pro Runner.
- **agy:** `agy -p "…" --model gemini-4-hydrogen-high --output-format json --json-schema schema.json --print-timeout 10m --mode plan --sandbox`. agy hat keinen Netz-Allowlist-Mechanismus, die Einschränkung muss also von außen kommen.
- **Netz-Allowlist:** Der Runner-Container hängt nur in einem `internal`-Netz, sein einziger Weg nach draußen ist ein Squid-Proxy mit `dstdomain`-Liste. Darauf stehen die drei Plattformen plus die Modell-Endpunkte (chatgpt.com bzw. Google), denn ohne die kann der Agent nicht denken.
- **Playwright-MCP ist keine Sicherheitsgrenze** (`--allowed-origins` lässt laut Doku Redirects durch). Deshalb bekommt der Agent **unseren eigenen „safe-browse“-MCP** (siehe 3.5) statt Playwright-MCP.

---



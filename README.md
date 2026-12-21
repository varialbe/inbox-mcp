# inbox-mcp

Privater MCP-Connector für die **eigenen** Postfächer bei WG-Gesucht, Kleinanzeigen und ImmoScout24, gedacht für ChatGPT (Plugins / Developer Mode) und Claude (Custom Connector). Fork von [alwinpaul1/flatsearch](https://github.com/alwinpaul1/flatsearch) (`upstream`-Remote), portiert auf Node 24 + SQLite + Docker. Plan und Architektur: [docs/PLAN.md](docs/PLAN.md), Auth: [docs/AUTH.md](docs/AUTH.md), Deployment: [docs/DEPLOY.md](docs/DEPLOY.md).

## Was es kann

| Tool | Zweck |
|---|---|
| `list_conversations`, `get_conversation`, `search_messages` | Postfach aus dem lokalen Cache (Volltextsuche), Live-Refresh bei Bedarf |
| `list_attachments`, `get_attachment` | Anhänge als einmaliger, 5 Minuten gültiger Download-Link |
| `read_attachment` | Anhang direkt lesen: Bilder als Bild, PDFs/Text als extrahierter Text (Scans → Download-Link) |
| `list_prospects`, `get_prospect`, `update_prospect` | Zentrale Tabelle aller Mietinteressenten/Kontakte über alle Plattformen: Rolle, Stage, Kontaktdaten, Notizen, Verlauf |
| `list_my_ads`, `get_my_ad`, `edit_my_ad` | Eigene Inserate lesen und bearbeiten (ohne Neu-Upload/SMS). Kleinanzeigen: Titel, Beschreibung, Preis, Festpreis/VB, Attribute (App-API, ganze Anzeige als XML, danach Vergleich). WG-Gesucht: Titel, Freitexte, Kosten, Größe, Verfügbarkeit (über den Login-Chrome und die Offer-API der Seite, danach Vergleich). ImmoScout24: keine eigenen Inserate |
| `add_my_ad_photos` | JPEG-Fotos an eine eigene Kleinanzeigen-Anzeige anhängen |
| `list_documents` | Eigene Dokumente (Schufa, Gehaltsnachweise, Fotos …) aus `data/server/documents/` zum Mitschicken |
| `get_listing` | Details zur Anzeige hinter einem Chat |
| `browse` | Plattform-Seite in deiner eingeloggten Session öffnen: Text + Screenshot-Link, nur lesen, nur die drei Domains |
| `sync_now`, `session_status`, `create_login_link` | Sync anstoßen, Login-Status, neuer Login-Link |
| `agent_lookup`, `agent_result` | Stufe 3: sandboxed Codex/agy-Agent liest über safe-browse (nur wenn Stufe 1/2 nicht reichen) |
| `send_message` mit `attachments` | Anhänge senden: Kleinanzeigen nur Bilder (JPEG/PNG), ImmoScout24 auch PDF/Word/Text, WG-Gesucht noch nicht |
| `send_message`, `contact_listing` | **Schreiben – standardmäßig aus.** Ohne `WRITE_ENABLED=true` nur Dry-Run, danach zusätzlich `confirm: true`, alles im Audit-Log |

Alle Texte von Plattformen sind als `untrusted_content` markiert. Kein Tool schickt Daten an Dritte.

## Sessions & Interessenten

- **Persistente Plattform-Sessions:** Keepalive alle 30 min. Endet eine Server-Session, übernimmt der Server sie automatisch aus dem persistenten Login-Chrome (max. 1×/2 h je Plattform, Log `session heal …`). Nur wenn auch der Chrome ausgeloggt ist, kommt per Telegram ein Login-Link.
- **Stages** (`prospects.stage`): `neu` → `in_kontakt` → `besichtigung_geplant` → `besichtigt` → `unterlagen_angefragt` → `unterlagen_erhalten` → `zusage` → `vertrag`; außerdem `absage_von_mir`, `absage_vom_kontakt`, `archiviert`. Jede Konversation wird automatisch ein Eintrag; `neu` → `in_kontakt` passiert automatisch, sobald geantwortet wurde. Jede Änderung landet in `prospect_events`.

## Architektur (docker compose)

| Service | Netze | Aufgabe |
|---|---|---|
| `mcp-server` | internal, egress, agentnet | MCP (Streamable HTTP), OAuth 2.1 (nur Owner: Passwort + TOTP), Login-Seite, Cache/Sync, `/dl/` |
| `browser` | internal, egress | Google Chrome + noVNC; Login-Modus ohne CDP, sonst CDP nur intern (`browser-internal`) |
| `agent-runner` | agentnet | Codex (`gpt-6-luna`) / agy (`gemini-4-hydrogen-high`), read-only, nur safe-browse |
| `egress-proxy` | agentnet, egress | Squid, nur Modell-Endpunkte |

Nur `127.0.0.1:8787` wird veröffentlicht; Apache macht TLS und blockt `/internal`.

## Setup (Kurzfassung)

1. `.env.example` → `.env`; Secrets erzeugen: `ACCOUNT_ENC_KEY`, `BROWSER_CONTROL_TOKEN`, `AGENT_RUNNER_TOKEN` je `openssl rand -hex 32`.
2. Owner anlegen: `docker compose run --rm mcp-server node scripts/owner-init.mjs` → Passwort eingeben, TOTP-URI in die Authenticator-App, beide Zeilen in `.env` (Hash in einfachen Anführungszeichen lassen).
3. Optional: Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`), Agent-Login (`data/agent-auth/codex/auth.json`, `data/agent-auth/agy/`).
4. `docker compose up -d --build`, Apache-Vhost laut [docs/DEPLOY.md](docs/DEPLOY.md).
5. Login-Link: `docker compose exec mcp-server node scripts/login-link.mjs` (oder Tool `create_login_link`) → Link öffnen → Passwort + TOTP → im Remote-Browser bei den drei Plattformen einloggen (Google, 2FA, Captchas gehen) → „Fertig – Sitzungen übernehmen“ → ✅/❌.

## Checkliste: Connector in ChatGPT hinzufügen

1. ChatGPT (Web) → **Plugins** → **+** → *Add custom MCP server* (falls nicht sichtbar: Einstellungen → Apps → Erweitert → Developer Mode einschalten).
2. Name `Inbox`, URL `https://inbox.varialbe.xyz/mcp`, Authentifizierung **OAuth** (Client-Registrierung automatisch; ChatGPT nutzt CIMD).
3. Sign-in-Fenster: Passwort + 6-stelliger TOTP-Code → zurück zu ChatGPT.
4. Test im neuen Chat: „Welche Plattformen sind verbunden?“ (`session_status`), „Zeig meine ungelesenen Nachrichten“ (`list_conversations`), „Suche in meinen Nachrichten nach Besichtigung“ (`search_messages`).
5. Hinweis Plus-Plan: OpenAI erlaubt dort evtl. nur lesende Tools; `send_message` dann nur in Claude.
6. Nach Server-Updates: im Connector **Refresh** und neuen Chat starten.

## Checkliste: Claude

Einstellungen → Connectors → *Add custom connector* → `https://inbox.varialbe.xyz/mcp` → Sign-in wie oben. Claude Code: `claude mcp add --transport http inbox https://inbox.varialbe.xyz/mcp`.

## Tests

`cd worker && npm test && npm run typecheck`; MCP Inspector: `npx @modelcontextprotocol/inspector --cli https://…/mcp --transport http --header "Authorization: Bearer <fsk_…>" --method tools/list`.

---

## Upstream-Doku (flatsearch)

An MCP server for finding rental flats in Germany, running as a Cloudflare Worker. It searches Kleinanzeigen and WG-Gesucht, reads single ads into a normalised structure, computes door-to-door public-transport commutes, and, for each signed-in person, reads and sends messages on both sites with their own accounts.

## Lokal starten (Node.js)

Der Server läuft mit Node.js 24 und speichert Daten, Schlüssel und Sitzungen in einer SQLite-Datei unter `DATA_DIR` (standardmäßig `./data`). Kopiere `.env.example` nach `.env`, setze mindestens `PUBLIC_BASE_URL` auf `http://localhost:8787`, und starte:

```sh
cd worker
npm ci
npm run build
npm start
```

Für die lokale Anmeldung ohne OAuth kannst du einen Owner-Bearer-Key erzeugen und später wieder auflisten:

```sh
npm run keys -- add owner
npm run keys -- list
```

Der Schlüssel wird einmalig ausgegeben. `/healthz` gibt `ok` zurück. Der MCP-Endpunkt ist `/mcp`.

### Lokal starten (Docker)

Lege `.env` aus `.env.example` an, setze `PUBLIC_BASE_URL` und starte den Dienst:

```sh
sg docker -c "docker compose build mcp-server"
sg docker -c "docker compose up -d mcp-server"
```

Der Container veröffentlicht Port 8787 nur auf `127.0.0.1`; Apache kann ihn als Reverse Proxy verwenden. SQLite-Dateien liegen im gemounteten `./data`-Verzeichnis.

The server holds no search criteria. Budget, size, commute and lease rules belong to the person searching: the MCP client (for example Claude) takes them from the user and applies them to the data the tools return.

Everything lives in `worker/` (TypeScript). The server is reached over Streamable HTTP at `https://flatsearch.alwinpaul.me/mcp`.

## Connect a client

You need only the server address and an invite link from the person who runs the server. There is no key to copy and no header to set.

### 1. Before you start

- Open your invite link (`https://flatsearch.alwinpaul.me/join/...`) in any browser. The page shows your own server address, which ends in your invite code: `https://flatsearch.alwinpaul.me/mcp/i/fsi_...`. Copy the commands from that page. The examples below use `<your address>` in its place.
- The address carries the invite, so the sign-in page asks only for a name, whichever browser your client opens.
- To read and send messages from your own accounts, install the Chrome extension **[EditThisCookie (V3)](https://chromewebstore.google.com/detail/editthiscookie-v3/ojfebgpkimhlhcblbalbfjblapadhbol)** and sign in on [kleinanzeigen.de](https://www.kleinanzeigen.de) and [wg-gesucht.de](https://www.wg-gesucht.de) in the same Chrome. Searching works without it.

### 2. Add the server

**Any AI agent.** Paste this message into your agent and it adds the server for you:

```text
Add the remote MCP server "flatsearch" at <your address> (Streamable HTTP, no API key or header; it signs in with OAuth in my browser). For Claude Code run: claude mcp add --transport http flatsearch <your address> . For Codex run: codex mcp add flatsearch --url <your address> . Then start the sign-in so the browser page opens, and tell me when it is connected.
```

**Claude Code.** Run this in a terminal, then type `/mcp` in Claude Code and choose flatsearch:

```sh
claude mcp add --transport http flatsearch <your address>
```

**Codex.** Run this in a terminal. If no sign-in page opens, run `codex mcp login flatsearch`:

```sh
codex mcp add flatsearch --url <your address>
```

**Claude Desktop and claude.ai.** Open Settings, then Connectors, choose Add custom connector and paste your address.

**Other clients.** A client that only starts local servers can use this as the command:

```sh
npx -y mcp-remote <your address>
```

The plain address `https://flatsearch.alwinpaul.me/mcp` works too. The sign-in page then asks for the invite code, unless the same browser opened the invite link in the last hour.

### 3. Sign in

1. Your client opens a sign-in page in the browser. Enter a name. If the page asks for a code, type the one shown on your invite page.
2. The next two pages connect your Kleinanzeigen and WG-Gesucht accounts. On each site, click the EditThisCookie (V3) icon, press **Export**, and upload the downloaded `.json` file. Press **Skip for now** to do it later by asking your agent for `account_login`.
3. The browser hands back to your client. You can now search, read ads, check commutes, and read and send messages with your own accounts.

Every person gets their own identity: saved statuses, seen ads and site sessions are never shared.

The owner's own client inside this repository uses the bundled `.mcp.json` with a personal `fsk_` key read from the macOS Keychain entry `flatsearch-mcp-key`. Keys like that still work, but friends do not need one.

## Tools

| Tool | What it does |
| --- | --- |
| `search_listings` | Result cards from one or both sites |
| `get_listing` | One ad: cost breakdown, facts, full description |
| `commute` | Door-to-door travel time and route distance between two places, by public transport, on foot or by bike |
| `commute_many` | The same from up to 10 starting points to one destination in one call |
| `find_kleinanzeigen_location` | Location ids for a place name or postcode |
| `find_wggesucht_location` | WG-Gesucht city ids for a city name, with state and country |
| `set_listing_status` | Remember a label and note for an ad |
| `clear_listing_status` | Delete that label |
| `list_listing_statuses` | All ads with a label |
| `account_status` | Whether a session is stored for each site |
| `account_login` | A single-use link to the page where you upload your session |
| `account_logout` | Delete the stored session of one site |
| `list_conversations` | Inbox of your account on one site with unread flags |
| `get_conversation` | The messages of one conversation, received and sent |
| `reply_to_conversation` | Send a reply; needs `confirm: true` |
| `contact_listing` | Send a first message to an ad; needs `confirm: true` |

### `search_listings`

A site is searched when its location id is given. Every filter is optional and unset by default.

| Parameter | Default | Kleinanzeigen | WG-Gesucht |
| --- | --- | --- | --- |
| `kleinanzeigen_location_id` | none | required for this site | |
| `wggesucht_city_id` | none | | required for this site |
| `radius_km` | none | yes | ignored |
| `price_min`, `price_max` | none | yes | yes |
| `size_min_m2` | none | yes | yes |
| `rooms_min`, `rooms_max` | none | yes | yes |
| `furnished` | none | yes | yes |
| `lease` (`any`, `permanent`, `temporary`) | `any` | ignored | yes |
| `property_types` (`flat`, `one_room_flat`, `shared_room`, `house`) | `flat`, `one_room_flat` | flats only | yes |
| `keyword` | none | yes | ignored |
| `seller_type` (`any`, `private`, `commercial`) | `any` | yes | ignored |
| `sort` (`newest`, `price_asc`) | `newest` | yes | yes |
| `pages` (1 to 5) | 1 | yes | yes |
| `only_new` | `false` | yes | yes |
| `exclude_keywords` | none | title | title and advertiser |

The result holds `listings`, `excluded_count` and one report per site in `sites`. A report lists the filters that site could not apply in `notes`. When one site fails, its report carries `error_kind` (`captcha`, `blocked` or `error`) and the other site's cards are still returned. The call fails only when every site fails.

Each card has `is_new`: true when no earlier search with the same key returned the ad.

### `get_listing`

Takes the ad URL. Returns `source`, `address`, `coordinates`, `photos`, `costs` (`headline_price_eur`, `cold_rent_eur`, `warm_rent_eur`, `extra_costs_eur`, `heating_costs_eur`, `other_costs_eur`, `deposit_eur`, `buyout_eur`), `size_m2`, `rooms`, `furnished`, `available_from`, `available_until`, `fixed_term`, `online_viewing`, `posted`, `features`, `details`, `sections`, `description`, `seller` (`name`, `kind`, `member_since`, `ads_online`, `badges`), `unavailable` and the stored `status`.

A field the ad does not state is null. The two sites publish different fields, so read `description` as well.

### Data sources

| Site | Search | Single ad | `source` |
| --- | --- | --- | --- |
| Kleinanzeigen | JSON interface of the Android app (`api.kleinanzeigen.de`) | the same interface | `app_api` |
| WG-Gesucht | HTML result pages | public JSON (`/api/public/offers/<id>`) | `json_api` |

When a JSON source fails, the HTML page is read instead: the ad then has `source: "website"` and fewer fields, and a search says so in the site's `notes`. A block (HTTP 403 or 429) is reported and not retried on the website.

The Kleinanzeigen interface has no public key of its own. Requests carry the client credentials that are built into the Android app and identify as that app, with no user account. Kleinanzeigen can change or close this at any time. When it answers HTTP 426, set `KA_APP_VERSION` in `wrangler.jsonc` to the current app version. The furnished filter and the size and room ranges are applied by this interface; on the website fallback `furnished: true` becomes the keyword `moebliert`.

`coordinates` is what the site gives for the ad. When the advertiser hides the street it is the centre of the postcode area.

### `commute`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `origin`, `destination` | required | Address with postcode and city, a named place, or `latitude,longitude` such as the `coordinates` of `get_listing` |
| `mode` | `transit` | `transit`, `walk` or `bike` |
| `time` | `08:00` | Local time in Germany |
| `time_is` | `departure` | `departure` or `arrival` |
| `dates` | next weekday | Up to three dates, `YYYY-MM-DD` |

Returns the fastest connection per date with its legs, transfers, walking metres, minutes door to door and `distance_km`, the length of the route actually travelled. A transit leg's length is measured along the path the provider returns for it, and `distance_km` is null when a leg has no path. `fastest_minutes` and the top-level `distance_km` describe the fastest connection over all dates. A transit search answers with the walk (`kind: "walk"`) when walking the whole way is faster. `walk` and `bike` return the routed path along streets up to two hours long and ignore `time` and `dates`. `replacement_bus` is true when a bus runs under a rail line's name or is marked as replacement service, and null when the provider gives no line names. `source` names the provider that answered and `failed_providers` lists the ones tried before it. Answers are cached in Workers KV for 24 hours.

`commute` uses [Transitous](https://transitous.org), a community service for open-source, non-commercial projects. It covers all of Germany from the DELFI timetable feed. Set `FLATSEARCH_CONTACT` to your project page; it is added to the `User-Agent`. More than about 720 routing requests a day need prior agreement with its operators. The tool returns Transitous' attribution in `attribution`.

### `commute_many`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `origins` | required | 1 to 10 starting points, each `latitude,longitude` or an address |
| `destination` | required | As for `commute` |
| `mode` | `transit` | `transit`, `walk` or `bike` |
| `time`, `time_is` | `08:00`, `departure` | Used by `transit` only |
| `date` | next weekday | One date, used by `transit` only |

Returns one entry per origin in the order given, each with `minutes`, `distance_km`, `walking_m`, `transfers`, `legs` and `kind`. An origin that cannot be located or routed carries an `error` and the others are still answered. `walk` and `bike` send one street-routing request for all origins. `transit` sends one request per origin that is not in the cache, 300 ms apart, and shares its cache with `commute`.

Use these two tools for every distance or travel time. The straight line between two map pins says little about the way on foot.

## Login per Remote-Browser

Statt Cookies manuell mit einer Browser-Erweiterung zu exportieren, meldet sich der Owner über einen **echten, nicht automatisierten Google Chrome** im Container `browser` (`docker/browser/`) an. Der Bildschirm wird per noVNC direkt in die geschützte Login-Seite eingebettet, sodass auch „Mit Google anmelden“, 2FA und Captchas normal funktionieren.

### Ablauf
1. Einmal-Link (15 Minuten gültig, 32 Byte Zufall, nur SHA-256-Hash gespeichert) erzeugen:
   - Per MCP-Tool `create_login_link` (oder `account_login`),
   - Per CLI: `cd worker && npm run login-link`,
   - Oder automatisch per Telegram (`TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`), sobald `keepAlive()` eine abgelaufene Sitzung (`ended`) erkennt (pro Plattform maximal alle 6 Stunden).
2. Im eigenen Browser `/login/<token>` öffnen und mit Owner-Passwort + TOTP anmelden. Der Link wird beim ersten erfolgreichen Login verbraucht; der Server setzt das Session-Cookie `inbox_login` (`HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/login`, 30 Minuten).
3. Auf `/login` verbindet sich der gebündelte noVNC-Client über `/login/vnc` (WebSocket-Proxy im `mcp-server`, der zuerst das Session-Cookie prüft) mit `browser:6080`. Über die Buttons „Login-Seite öffnen“ werden ausschließlich die drei Plattformen sowie `accounts.google.com` geöffnet.
4. Ein Klick auf „Fertig – Sitzungen übernehmen“ schaltet Chrome kurz in den Modus `service` (Port `9222` nur im internen Docker-Netz), liest die Cookies per `playwright-core` `connectOverCDP` (ohne den User-Browser zu schließen), filtert Bot-Schutz-Cookies (`aws-waf-token`, `reese84`, `datadome`, …) heraus, speichert die Sitzungen im verschlüsselten Vault und schaltet Chrome direkt wieder zurück in den Modus `login` (ohne Debug-Port).
5. Den aktuellen Zustand liefert das MCP-Tool `session_status`.

### Warum ein eigenes schlankes Debian-Image statt `lscr.io/linuxserver/chrome`?
- **Echtes Google Chrome stable** statt Chromium (wichtig für Google-SSO-Kompatibilität) ohne Automationsflags während des Logins.
- **Saubere Modus-Umschaltung (`login` ↔ `service`)** über eine kleine interne Control-API (Port `7000`, `X-Control-Token`): Chrome startet im Modus `login` ohne `--remote-debugging-port` und im Modus `service` mit CDP nur im internen Netz.
- **Kein Root-Terminal oder Zusatz-UI im Viewer**: `openbox` ohne Terminal-Menü, `x11vnc` nur auf `127.0.0.1:5900` und `novnc`/`websockify` auf `6080` rein über TCP/WebSocket hinter dem Session-Gate des Servers.

### Smoke-Test
```sh
docker compose build browser
./scripts/browser-smoke.sh
```

## Your own account

Both sites are signed in to with Google, which cannot be scripted, so connecting an account is a one-time step in your own browser. The sign-in pages above offer it right away. To connect or reconnect later:

1. Call `account_login` for the site. It returns a link of the form `https://flatsearch.alwinpaul.me/account/<token>`, valid for 10 minutes and usable once.
2. Sign in on the site in your browser, export its cookies with the [EditThisCookie (V3)](https://chromewebstore.google.com/detail/editthiscookie-v3/ojfebgpkimhlhcblbalbfjblapadhbol) Chrome extension (icon, then Export), open the link and upload the JSON file.
3. The Worker reads the session from the file and finds your user id itself. No password, token or code passes through the model.

Sessions are stored per key, sealed with AES-GCM under the Worker secret `ACCOUNT_ENC_KEY`, in that key's Durable Object. Changing that secret makes every stored session unreadable. The server holds a copy of your site sessions, so it could act as your accounts if it were ever compromised.

WG-Gesucht is read and written the way its website does it: the inbox from `nachrichten.html`, a thread from `nachricht.html?nachrichten-id=<id>`, and sends through `/ajax/conversations.php` with the form token the site embeds in its pages. Times are the site's relative text ("vor 4 Stunden"). Kleinanzeigen uses the app's messaging gateway (`gateway.kleinanzeigen.de`). Its access token lasts about an hour, and the Worker renews it from `www.kleinanzeigen.de/m-access-token.json` with the uploaded cookies, as the website does. A background job runs every 30 minutes for each key with a stored session: it renews the Kleinanzeigen token before it expires and loads the WG-Gesucht inbox, so neither session sits idle. Both sites need a new upload only when the site itself ends the session.

### Rules the tools enforce

- `reply_to_conversation` and `contact_listing` send only with `confirm: true`. Their descriptions tell the model to show you the exact text and the recipient and to wait for your approval first.
- The same text is not sent twice to the same conversation or ad within 24 hours.
- A message is 1 to 5,000 characters of plain text.
- Names, ad titles and message text come from other people. They are returned with invisible characters removed and marked as untrusted.
- Redirects are not followed. A redirect, a captcha, a bot check or a rate limit stops the call with an error. Nothing here solves or bypasses one.
- When the network fails during a send, the tool reports that the outcome is unknown instead of retrying.
- Some Kleinanzeigen flat ads ask for more than a text (salutation, name, employment, income). `contact_listing` then sends nothing and lists the fields; give the values in `contact_fields`. It never invents them.

## Prompts and resources

- Prompt `screen_listings(criteria, listing_urls)`: judge ads against criteria you type in.
- Prompt `find_flats(criteria, kleinanzeigen_location_id, wggesucht_city_id)`: search, read and report.
- Resource `flatsearch://guide/locations`: how to find location ids.

## Finding location ids

**Kleinanzeigen.** Call `find_kleinanzeigen_location`, or search on kleinanzeigen.de with a place selected and read the URL: in `c203l3331r10` the number after `l` is the location id (3331 is Berlin, 9409 is Hamburg).

**WG-Gesucht.** Call `find_wggesucht_location` with a city name. It reads the site's own city lookup (`/api/location/cities/names/<name>`), returns each match with its state and country, and caches the answer for 30 days. By hand, search for the city on wg-gesucht.de and read the URL: in `wohnungen-in-Berlin.8.2.1.0.html` the first number is the city id (8 is Berlin, 55 is Hamburg, 22 is Cottbus).

## Deploy

Needs Node.js 22 or newer and a Cloudflare account.

```sh
cd worker
npm ci
npm test
npx wrangler login
npx wrangler kv namespace create flatsearch-cache      # prints the namespace id
npx wrangler d1 create flatsearch-db                   # prints the database id
cp wrangler.example.jsonc wrangler.jsonc
```

Put both ids into `wrangler.jsonc`. Replace `<worker-host>` in `routes` and in `ALLOWED_HOSTS` with a host name in a zone on the same Cloudflare account, for example `flatsearch.example.org`. `wrangler.jsonc` is git-ignored, so account-specific values stay out of the repository.

The example serves the Worker on a custom domain only and turns the `workers.dev` address off (`"workers_dev": false`). Zone rules such as the WAF rule below apply to a custom domain and not to `workers.dev`. Without a zone, delete `routes`, set `"workers_dev": true` and put `flatsearch.<your-subdomain>.workers.dev` into `ALLOWED_HOSTS`; the Worker's own throttle still applies.

```sh
npm run migrate      # creates the tables in D1
npm run deploy       # prints the Worker URL
```

| Variable in `wrangler.jsonc` | Default | Purpose |
| --- | --- | --- |
| `ALLOWED_HOSTS` | any | Comma-separated hosts the Worker answers on; other hosts get 421 |
| `ALLOWED_ORIGINS` | none | Browser origins allowed to call the server; any other `Origin` header gets 403 |
| `FLATSEARCH_CONTACT` | none | Project page or contact address added to the `User-Agent` of Transitous requests |
| `BROWSER_USER_AGENT` | a desktop Chrome | `User-Agent` sent to the rental sites |

The account tools need one secret, `ACCOUNT_ENC_KEY`, which seals the stored site sessions: `npx wrangler secret put ACCOUNT_ENC_KEY`. Store every secret this way, never in `wrangler.jsonc`.

The server sends no CORS headers, accepts request bodies up to 256 KB (JSON nested at most 32 levels, at most 20 messages in a batch) and answers errors without stack traces. `get_listing` fetches only `https://www.kleinanzeigen.de` and `https://www.wg-gesucht.de`; a redirect to any other host, scheme or port is not followed. Invocation logs are off, so request headers and addresses are not stored; the Worker's own log lines show the key label only.

Ad text is written by strangers and reaches your model through the tool results. The server marks it as untrusted in its instructions and schemas and removes invisible characters, but the model on your side decides what to do with it.

## Edge rule

A request without a well-formed key still counts against the free plan's daily Worker requests. On a custom domain a WAF custom rule (Security, WAF, Custom rules; free plan) stops such requests before they reach the Worker, while letting the sign-in, join and upload pages and the keyless `/mcp` discovery request through:

```
(http.host eq "<worker-host>"
 and not starts_with(http.request.uri.path, "/account/")
 and not starts_with(http.request.uri.path, "/join/")
 and not starts_with(http.request.uri.path, "/authorize/finish/")
 and not http.request.uri.path in {"/authorize" "/token" "/register" "/.well-known/oauth-protected-resource" "/.well-known/oauth-protected-resource/mcp" "/.well-known/oauth-authorization-server"}
 and not (http.request.uri.path eq "/mcp" and ssl and not any(http.request.headers.names[*] == "authorization"))
 and (not ssl or not ((starts_with(lower(http.request.headers["authorization"][0]), "bearer fsk_") or starts_with(lower(http.request.headers["authorization"][0]), "bearer fso_")) and len(http.request.headers["authorization"][0]) eq 54)))
```

Action: Block. Requests with a malformed key then get Cloudflare's 403; a keyless `/mcp` request gets the Worker's 401, which tells the client where to sign in.

## Keys

Run these in `worker/`, logged in to the same Cloudflare account:

```sh
npm run keys -- add <label>         # prints the key once
npm run keys -- list
npm run keys -- revoke <label>
```

A key is 32 random bytes with the prefix `fsk_`. D1 stores only a salted SHA-256 hash, and the Worker compares in constant time. A change applies to the next request. Logs show the label, never the key.

## Invites

Friends do not get a key. They sign in through the browser with an invite, and the Worker creates their label itself.

```sh
npm run keys -- invite create                     # one use, 7 days; prints an fsi_ code once
npm run keys -- invite create --uses 5 --expires 30
npm run keys -- invite create --label <label>     # sign in again to an existing label
npm run keys -- invite list
npm run keys -- invite revoke <id>
```

Send the person the join link `https://<worker-host>/join/<code>`. It shows the add steps for each client and remembers the invite, so the sign-in page asks only for a name. `revoke <label>` also ends every token that label signed in with. The owner of this server creates join links from Telegram with the Hermes command `/invite_flatsearch [uses] [days]`.

## Free plan limits

| Limit | Free plan | A two-page search on both sites |
| --- | --- | --- |
| Subrequests per invocation | 50 | about 10: 4 or 5 pages, the rest D1 and KV |
| CPU time, Worker | 10 ms | about 1 ms: it checks the key and hands over |
| CPU time, Durable Object | 30 s | about 40 ms: parsing happens here |
| KV writes per day | 1,000 | one per new commute answer |

Parsing two result pages takes more than the 10 ms a free Worker gets, which is why the Durable Object does that work.

## Fair use

Kleinanzeigen and WG-Gesucht do not offer a public API, and their terms of use restrict automated access. This server is meant for one person's own flat search at the volume a person would produce by hand. You are responsible for how you use it.

- Requests to a site are spaced 1 to 2 seconds apart and run one at a time.
- Fetch one or two result pages per search and open only the ads you would read.
- WG-Gesucht shows a captcha after roughly 25 result pages from one IP address. The server reports this as `error_kind: "captcha"` and stops. It never solves or bypasses a captcha. Open the site in a normal browser and wait before searching again.
- Do not run it on a schedule tighter than a person would check by hand, and do not redistribute scraped ads.
- The commute tool uses a free community service. Answers are cached; use it sparingly and follow the provider's usage policy.

## Development

```sh
cd worker && npm test && npm run typecheck
```

Parser tests run offline against trimmed pages in `worker/test/fixtures`. Personal names, phone numbers and e-mail addresses in those pages are replaced with placeholders.

Layout of `worker/`:

- `src/server.ts`: MCP tools, prompts and the resource
- `src/kleinanzeigen.ts`, `src/wggesucht.ts`, `src/kaApi.ts`: URL building, fetching and parsing, registered in `src/sites.ts`
- `src/commute.ts`: transit lookups
- `src/accounts.ts`, `src/accountSites.ts`, `src/accountTools.ts`: inbox, conversations and sending; `src/setup.ts`: the upload page; `src/vault.ts`: sealing
- `src/auth.ts`, `src/guard.ts`, `src/throttle.ts`, `src/web.ts`: keys, request checks, failed-auth throttle, paced site sessions
- `migrations/`: the D1 schema; `scripts/keys.mjs`: key management

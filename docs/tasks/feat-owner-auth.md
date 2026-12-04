# Task B – feat/owner-auth (Codex Luna)

Ziel: **Nur der Owner** kann sich verbinden. ChatGPT (CIMD oder DCR) und Claude (DCR bzw. CIMD) funktionieren als OAuth-Clients. Schreib-Tools sind hart gesichert.

## Umsetzen
1. **`worker/src/owner.ts` implementieren** (Signatur bleibt, sie ist der Vertrag für Task C):
   - Passwort: scrypt (`node:crypto`, Format siehe Kommentar), Vergleich mit `timingSafeEqual`.
   - TOTP: RFC 6238 (SHA-1, 6 Ziffern, 30 s, Fenster ±1). Replay-Schutz: Die zuletzt benutzte TOTP-Step-Nummer wird persistent gespeichert (gib dafür eine kleine Storage-Abhängigkeit als optionalen Parameter oder eigene D1-Tabelle per Migration rein). Tests mit RFC-6238-Testvektoren.
   - CLI `npm run owner:init`: fragt das Passwort ab (stdin, ohne Echo), erzeugt den Hash und ein TOTP-Secret und gibt die `.env`-Zeilen sowie eine `otpauth://`-URI aus; wenn `qrcode-terminal` o. Ä. leicht verfügbar ist, auch einen QR-Code im Terminal.
2. **OAuth (`src/oauth.ts`)**:
   - Invite-Code-Flow ersetzen: `/authorize` zeigt ein Formular mit Passwort und 6-stelligem Code (weiterhin **kein JavaScript**, gleiche Hash-CSP). Bei Erfolg wird für das Label `OWNER_LABEL` ausgestellt.
   - Fehlversuche laufen in den bestehenden Failed-Auth-Throttle, nach 5 Fehlern 15 min Sperre.
   - Invite- und Join-Routen sowie das Onboarding nach dem Login entfernen bzw. deaktivieren (der Login-Browser kommt aus Task C).
   - **CIMD** (Client ID Metadata Document) unterstützen: `client_id` ist eine https-URL. Metadaten nur von Hosts in `CIMD_ALLOWED_HOSTS` laden (Default `chatgpt.com,claude.ai`), Timeout 5 s, Größenlimit 64 KB, kein Redirect-Following, Cache 1 h.
     - `redirect_uri` muss im Dokument **und** in der Redirect-Allowlist stehen.
     - AS-Metadata: `client_id_metadata_document_supported: true`.
   - **DCR** bleibt, akzeptiert aber nur Redirect-URIs aus `OAUTH_REDIRECT_ALLOWLIST`. Default:
     - `https://chatgpt.com/connector_platform_oauth_redirect`
     - Präfix `https://chatgpt.com/connector/oauth/`
     - `https://claude.ai/api/mcp/auth_callback`
     - `https://claude.com/api/mcp/auth_callback`
     - http-Loopback (localhost bzw. 127.0.0.1, beliebiger Port) für MCP Inspector und Claude Code
   - RFC 9207: `iss` in jeder Authorization-Response (Erfolg und Fehler), `authorization_response_iss_parameter_supported: true`.
   - Prüfen bzw. sicherstellen:
     - PKCE nur mit S256.
     - `resource` (RFC 8707) wird an das Token gebunden und beim Verify gegen `${PUBLIC_BASE_URL}/mcp` geprüft.
     - `token_endpoint_auth_methods_supported: ["none"]`.
     - Refresh-Rotation bleibt.
3. **Write-Guard:**
   - Neues Env `WRITE_ENABLED` (Default false).
   - `reply_to_conversation` wird in **`send_message`** umbenannt (Alias nicht nötig).
   - `send_message` und `contact_listing`:
     - Bei `WRITE_ENABLED != "true"` wird **nichts** an die Plattform geschickt. Rückgabe ist ein Dry-Run: „Würde senden an <Gegenüber> (<Plattform>, Konversation <id>): <Text>“ mit dem Hinweis, dass Schreiben deaktiviert ist.
     - Bei `true` weiterhin `confirm: true` Pflicht.
   - Jeder Aufruf (Dry-Run, abgelehnt, gesendet, Fehler) kommt in die Tabelle `audit_log` (Migration): Zeit, Tool, Plattform, Ziel, Text, Ergebnis.
   - Tests beweisen, dass ohne Flag kein Fetch an eine Plattform passiert.
4. **Tool-Annotations** auf allen Tools:
   - Lese-Tools: `readOnlyHint: true, openWorldHint: false, destructiveHint: false`.
   - `send_message`, `contact_listing`, `account_logout`: `readOnlyHint: false, destructiveHint: true`.
   - Status-Tools (`set_listing_status` usw.): `readOnlyHint: false, destructiveHint: false`.
5. **Repo-Hygiene:**
   - `.pre-commit-config.yaml` mit gitleaks (lokal installierbar per `pipx install pre-commit`; nicht global installieren, nur die Config).
   - `.gitleaks.toml` mit Allowlist für Test-Fixtures, falls nötig.

## Akzeptanz
- `npm test` und `npm run typecheck` grün, mit neuen Tests für: TOTP-Vektoren, Replay, Passwort, Throttle, CIMD (erlaubter und verbotener Host, redirect_uri nicht im Dokument), DCR-Allowlist, `iss`-Parameter, Resource- bzw. Audience-Mismatch, Write-Guard (kein Fetch, Audit-Zeile).
- Kurze Doku in `docs/AUTH.md`: wie man den Owner initialisiert, welche Redirect-URIs erlaubt sind, wie ChatGPT und Claude sich verbinden.

Nicht anfassen: `src/node/**`, Docker-Dateien, `src/index.ts` (außer Routen von Invite und Join entfernen), `src/login/**`.

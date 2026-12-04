# Task D – feat/cache-sync (Codex Luna)

Ziel: lokaler Cache für Konversationen, Nachrichten und Anhänge mit Volltextsuche, ein vorsichtiger Hintergrund-Sync und die Lese-Tools aus dem Plan. Die Plattform-Zugriffe laufen weiter über den bestehenden `AccountService` (`listConversations`, `getConversation`); deren Fetch-Pfad wird nicht verändert (Task E1 baut parallel einen alternativen Transport).

## Umsetzen
1. **Migration `worker/migrations/0007_cache.sql`** (Nummer reserviert):
   - Tabellen `conversations` (platform, remote_id, title/listing_ref, listing_url, counterpart, last_message_at, last_snippet, unread, url, fetched_at, thread_fetched_at, raw_json) und `messages` (conversation key, remote_id, sender `me|them`, sent_at, text).
   - `messages_fts` als FTS5-Tabelle über text, counterpart und listing title, synchron gehalten per Triggern oder explizit.
   - Tabelle `attachments` (message key, remote_ref, filename, mime, size, source_url) und `sync_state` (platform, next_run_at, backoff_until, last_error, last_ok_at).
   - Prüfe, dass `node:sqlite` FTS5 kann (Node 24: ja).
2. **`worker/src/cache/store.ts`:** Upserts aus den bestehenden `ConversationList`/`ConversationDetail`-Typen (`src/accountSites.ts`) und Queries. Plattformunabhängiges Mapping in `src/cache/map.ts` mit Tests gegen die vorhandenen Fixtures (`test/fixtures/immoscout_inbox.json`, `immoscout_thread.json` usw.) und gegen kleine anonymisierte Fake-Objekte für Kleinanzeigen und WG-Gesucht.
3. **Anhänge:**
   - Felder aus den Thread-Daten extrahieren, soweit erkennbar. Kleinanzeigen: Attachment-URLs im Messagebox-JSON; Referenz ist `bostrot/mautrix-kleinanzeigen` `pkg/kleinanzeigen/api.go` `DownloadAttachment` (URL `https://api.kleinanzeigen.de/api/` auf `https://gateway.kleinanzeigen.de/messagebox/api/` umschreiben, mit Bearer-Token holen). Für WG-Gesucht und ImmoScout sind Anhänge noch unbekannt: Erkennung über generische Felder (`attachments`, `files`, `documents`, `uploads` mit URL und Name), sonst leer. Das wird später per Mitschnitt präzisiert.
   - Download über eine neue `AccountService`-Methode `fetchAttachment(site, ref)`, die den gespeicherten Session-Zustand nutzt (Kleinanzeigen: Bearer; die anderen: Cookies). Nur URLs der Plattform-Domains (`isPlatformUrl` aus `src/browser/contract.ts`), Größenlimit 25 MB.
   - Ausgabe über `FileVault` aus `src/files/signedLinks.ts` (existiert, nicht ändern): Link 5 min gültig, einmalig.
4. **Sync** `worker/src/cache/sync.ts`, gestartet aus `src/node/main.ts` (Scheduler mit `setTimeout`, Zustand in `sync_state`, überlebt Neustart):
   - Pro Plattform mit gültiger Session: Konversationsliste alle 20–40 min (Jitter). Höchstens 1 Plattform-Request alle 3–8 s pro Plattform (Token-Bucket bzw. Sleep mit Jitter).
   - Bei 403/429, Captcha oder `TransportFailure` exponentielles Backoff 15 min → 6 h und `last_error` setzen. Keine Wiederholung im selben Lauf.
   - **Ruhezeit 01:00–07:00 Europe/Berlin**: kein Sync.
   - **Wichtig – Gelesen-Status:** Einen Thread zu öffnen kann ihn auf der Plattform als gelesen markieren. Deshalb holt der Hintergrund-Sync **standardmäßig keine Threads mit `unread=true`**. Konfigurierbar über `SYNC_THREADS=read_only|all|none`, Default `read_only`: Threads nur nachladen, wenn sie gelesen sind und `last_message_at` sich geändert hat. Ungelesene werden erst bei explizitem `get_conversation` geholt.
   - Höchstens 10 Thread-Fetches pro Lauf und Plattform.
   - Sync pausiert, wenn eine Plattform-Session ungültig ist; der Keepalive mit Telegram-Benachrichtigung existiert schon.
5. **MCP-Tools** (in `src/accountTools.ts` bzw. einer neuen Datei `src/cacheTools.ts`; Fremdtext weiterhin mit `markUntrusted`/`UNTRUSTED_NOTICE` kennzeichnen; Annotations korrekt):
   - `list_conversations(platform?, unread_only?, since?, limit≤50)` aus dem Cache über alle Plattformen, mit `stale_seconds` pro Plattform. Ist der Cache für eine Plattform leer, einmal live holen. Die bisherige Signatur (site, page, limit) wird ersetzt; die Tool-Beschreibung entsprechend anpassen.
   - `get_conversation(platform, id, refresh?)` aus dem Cache. Live holen, wenn nicht gecacht, älter als `last_message_at` oder `refresh=true`. Der Hinweis „kann als gelesen markieren“ bleibt in der Beschreibung.
   - `search_messages(query, platform?, limit≤50)` per FTS5. Query sicher escapen, keine FTS-Syntax-Injection und keine Fehler bei Sonderzeichen. Liefert Snippet, Konversation, Plattform und Zeit.
   - `list_attachments(platform?, conversation_id?)` und `get_attachment(id)`; Letzteres gibt den signierten Link zurück.
   - `get_listing` existiert schon; sicherstellen, dass es pro Konversation via `listing_ref` aufrufbar ist (Konversation liefert die Anzeigen-ID bzw. URL mit).
   - `sync_now(platform?)` stößt den Sync an, höchstens 1× pro 5 min und Plattform, sonst Rückgabe mit Wartezeit.
6. Tests (vitest) für Mapping, FTS mit Sonderzeichen und Umlauten, Sync-Planung (Jitter-Grenzen, Ruhezeit, Backoff, `SYNC_THREADS`-Regeln, Rate-Limit mit Fake-Clock), Anhänge (Domain-Allowlist, Größenlimit, signierter Link) und Tools.

## Akzeptanz
- `cd worker && npm test && npm run typecheck && npm run build` grün.
- Kein echter Plattform-Request in Tests.
- **Nicht committen** (die Codex-Sandbox hält `.git` read-only), Claude committet.

Nicht anfassen: `src/login/**`, `src/oauth.ts`, `src/owner.ts`, `src/files/signedLinks.ts`, `src/browser/contract.ts`, `docker/**`.

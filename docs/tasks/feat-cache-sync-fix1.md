# Task D – Fortsetzung und Review-Fixes (feat/cache-sync)

Der erste Lauf wurde durch eine volle Festplatte abgebrochen (das ist behoben). Der bisherige Stand liegt im Worktree, darauf aufbauen. Offene Punkte:

1. **Scheduler verdrahten:**
   - In `src/node/main.ts` einen periodischen Sync starten: alle 60 s `sync_state.next_run_at` prüfen und fällige Plattformen über `CacheSync.run(platform)` laufen lassen.
   - Beim Start ohne Zustand den ersten Lauf zufällig in 1–5 min ansetzen.
   - Graceful Shutdown stoppt ihn.
   - `SYNC_ENABLED=false` (env) schaltet ihn ab, Default true.
2. **Tests** laut Spec (aktuell zu dünn):
   - FTS: Sonderzeichen wie `"`, `*`, `(`, `NEAR`, `-`, `:`, Umlaute (`Küche`), leere Treffer; keine Exception und kein FTS-Syntaxfehler.
   - Ruhezeit-Grenzen: 00:59, 01:00, 06:59 und 07:00 Berlin, auch in Sommer- und Winterzeit.
   - Backoff-Folge (15 min, Verdopplung, gedeckelt bei 6 h) und Reset nach Erfolg.
   - `SYNC_THREADS`: `read_only` holt **nie** ungelesene Threads, `none` holt keine, `all` holt alle (höchstens 10).
   - `sync_now` ist pro Plattform auf 1× in 5 min begrenzt.
   - Jitter-Grenzen: 20–40 min.
   - Anhänge: fremde Domain wird abgelehnt, Domain einer anderen Plattform wird abgelehnt, Redirect wird abgelehnt, mehr als 25 MB (deklariert und gestreamt) wird abgelehnt, Erfolg liefert einen signierten Link.
   - `list_conversations` und `search_messages` liefern Fremdtext markiert (`UNTRUSTED_NOTICE`).
3. **Kleinanzeigen-Anhänge:**
   - Vor dem Download denselben Token-Erneuerungspfad nutzen wie die anderen Kleinanzeigen-Aufrufe in `accounts.ts`/`accountSites.ts`, also nicht direkt `state.access_token`, das abgelaufen sein kann.
   - Bei 401 genau einmal erneuern und neu versuchen.
4. **`get_conversation`:**
   - Den Live-Abgleich der Konversationsliste (um neue Nachrichten zu erkennen) höchstens alle 2 min pro Plattform machen und dafür den Cache nutzen, statt bei jedem Aufruf zu laden.
5. **Code-Stil:**
   - `src/cache/*.ts` und `src/cacheTools.ts` lesbar formatieren, im Stil des restlichen Repos (eine Anweisung pro Zeile, Leerzeichen um Operatoren). Keine Logikänderung dabei.
6. `.env.example`: `SYNC_ENABLED`, `SYNC_THREADS` mit Kommentar.

Danach `cd worker && npm test && npm run typecheck && npm run build` grün. Nicht committen.

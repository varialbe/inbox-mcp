# Task B – Review-Fixes Runde 1 (feat/owner-auth)

Review von Claude. Beim Umbau wurden in `worker/test/oauth.test.ts` auch Tests gelöscht, die **nichts mit Invites zu tun haben**. Stell sie wieder her und passe sie an den Owner-Login (Passwort plus TOTP) an. Die alte Fassung kommt per `git show 42cec53:worker/test/oauth.test.ts`. Benötigt werden mindestens:

1. Ein unauthentifizierter Aufruf wird auf die Metadaten verwiesen, und die Metadaten beschreiben den Flow.
2. Die Registrierung erzeugt einen Public Client und lehnt unsichere bzw. nicht erlaubte Redirect-URIs ab.
3. Das Ratenlimit begrenzt Registrierungen pro Adresse.
4. Die Login-Seite ist strikt: Hash-CSP, kein Script, keine externen Assets, beide Farbschemata, `form-action` nur auf das Redirect-Ziel des Clients.
5. Eine kaputte Authorization-Anfrage bekommt eine Fehlerseite und wird **nie** weitergeleitet.
6. `fsk_`-Keys funktionieren unverändert weiter.
7. Fehlgeschlagene Logins laufen in den Failed-Auth-Throttle.
8. Ein Formular, das von einer fremden Seite gepostet wird, wird abgelehnt, bevor Passwort oder Code gelesen werden.
9. Der Code ist an PKCE, den Client und seine Lebensdauer gebunden und funktioniert genau einmal.
10. Access-Tokens laufen ab, Refresh rotiert, und ein ersetztes Refresh-Token gilt nur noch während der Gnadenfrist.
11. Ein Label zu widerrufen beendet dessen Access- und Refresh-Tokens. Ein Code, der vor dem Widerruf ausgestellt wurde, lässt sich nicht mehr einlösen. Falls das mit nur einem Owner-Label keinen Sinn mehr ergibt, kurz begründen und weglassen.
12. Ein OAuth-Token authentifiziert nie ein Label aus `DIAGNOSTIC_KEYS`.
13. Clients, die nie jemanden eingeloggt haben, werden aufgeräumt; Clients mit Tokens bleiben.
14. Eine Resource auf einem anderen Host oder mit Query-String wird abgelehnt.

Zusätzlich:
- Test, dass `verifyOwnerLogin` ohne Replay-Store **false** liefert. Außerdem den Replay-Store, den OAuth nutzt, als wiederverwendbare Funktion exportieren, z. B. `d1TotpReplayStore(db)` in `src/owner.ts`. Der Login-Browser-Branch nutzt ihn ebenfalls.
- Test im Write-Guard-Bereich: Mit `WRITE_ENABLED` anders als genau `"true"` (z. B. `"TRUE"`, `"1"`, leer) gibt es nur einen Dry-Run.

Hinweis: In dieser Sandbox ist `.git` schreibgeschützt. **Nicht committen**, nur die Dateien ändern und am Ende `npm test` sowie `npm run typecheck` grün melden. Claude committet.

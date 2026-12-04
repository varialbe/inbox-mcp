# Task E2 – Review-Fixes und Integration (feat/agent-fallback)

Review von Claude. Erst `git merge origin/main` (dort liegt jetzt Task E1: `src/browser/core.ts`, `fetcher.ts`, `src/tiers.ts`, browse-Tool). Konflikte sauber auflösen, dann:

1. **KRITISCH – Netztrennung:**
   - Der Runner hängt im Netz `internal` und erreicht damit den Browser direkt: CDP `browser-internal:9222`, noVNC `browser:6080` ohne Passwort, Control-API `browser:7000`. Ein per Prompt-Injection gekaperter Agent könnte so den eingeloggten Browser steuern, an safe-browse vorbei.
   - Fix: eigenes Netz `agentnet` (`internal: true`, **feste Subnet** z. B. `172.30.99.0/24`) nur für `mcp-server`, `egress-proxy` und `agent-runner`.
     - `agent-runner` ist **nur** in `agentnet`.
     - `egress-proxy` ist in `agentnet` und `egress`, **nicht** in `internal`.
     - `mcp-server` ist in `internal`, `egress` und `agentnet`.
   - `scripts/agent-smoke.sh` prüft zusätzlich, dass aus dem Runner `browser-internal:9222`, `browser:9222`, `browser:6080` und `browser:7000` **nicht** erreichbar sind (TCP-Connect schlägt fehl bzw. Name nicht auflösbar).
2. **Job-API-Herkunft enger:**
   - In compose für `mcp-server` `INTERNAL_NET_CIDRS` auf genau das `agentnet`-Subnet setzen.
   - Den Code-Default von `DEFAULT_INTERNAL_NET_CIDRS` auf **leer = alles ablehnen** ändern (fail closed).
   - Grund: Requests, die über Apache und den veröffentlichten Port kommen, erscheinen im Container mit der Docker-Gateway-IP aus 172.16.0.0/12.
   - Test: leere bzw. fehlende Config lehnt ab.
3. Fehlt `AGENT_RUNNER_TOKEN` bzw. ist es leer oder kürzer als 32 Zeichen, wird die Runner-API komplett deaktiviert (Test).
4. **Integration:**
   - In `src/node/main.ts` die echte `BrowseCore` aus `src/browser/core.ts` für die Job-API verdrahten (gleiche Busy- bzw. Login-Modus-Logik wie das browse-Tool).
   - `runAgentTier` in `src/tiers.ts` als optionale letzte Stufe einhängen, aber **nur für Lese-Aufgaben** und nur, wenn `agent` in `TIERS_<PLATFORM>` steht (Default bleibt `api,browser`).
   - `agent_lookup` und `agent_result` bleiben als explizite Tools.
5. **Doku** `docs/DEPLOY.md` (neu, kurz): Apache muss `/internal` hart blocken (`<Location /internal> Require all denied </Location>`) und darf nur `/mcp`, `/oauth*`, `/.well-known/*`, `/authorize`, `/token`, `/register`, `/login*` und `/dl/*` durchreichen.
6. Alles grün: `npm test`, `npm run typecheck`, `npm run build`, `docker compose build agent-runner egress-proxy`, `scripts/agent-smoke.sh`. Danach `docker builder prune -f`. Committen auf `feat/agent-fallback` (nicht pushen).

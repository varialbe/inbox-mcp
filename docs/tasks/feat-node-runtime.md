# Task A – feat/node-runtime (Codex Luna)

Ziel: flatsearch (Cloudflare Worker in `worker/`) läuft als normaler **Node-24-Server in Docker** auf einem VPS hinter Apache. Kein Cloudflare mehr nötig. Verhalten und alle bestehenden Tests bleiben erhalten.

## Umsetzen
1. **Runtime-Shims** in `worker/src/node/`, alle auf **einer** SQLite-Datei (`node:sqlite`, `DATA_DIR` env, Default `./data`, WAL):
   - `d1.ts`: D1Database-kompatibel (prepare/bind/first/all/run/raw, batch als Transaktion, exec). Orientier dich an `test/helpers/d1.ts`. Migrationen aus `worker/migrations/` beim Start anwenden (Tabelle `_migrations`).
   - `kv.ts`: KVNamespace-Subset, das der Code nutzt (get/put mit `expirationTtl`/`expiration`, delete, ggf. list), Ablauf beim Lesen prüfen und periodisch aufräumen.
   - `durable.ts`: DurableObjectNamespace (`idFromName`, `get` → Stub mit `fetch()` und den public Methoden wie `onboarding`), eine Instanz pro Name im Prozess. DurableObjectStorage (get/put/delete/list mit prefix/limit, getAlarm/setAlarm/deleteAlarm) persistent in SQLite. Alarme persistent mit Timer-Scheduler, der `alarm()` aufruft (auch nach Neustart). `ctx.waitUntil` = Promise mit Fehler-Logging.
   - `ratelimit.ts`: Ersatz für das `AUTH_FAILURES`-Ratelimit-Binding (20 pro 60 s pro Key).
   - Das `cloudflare:workers`-Import-Problem sauber lösen (z. B. eigene Basisklasse in `src/runtime.ts`, die Worker-unabhängig ist). Wrangler und Cloudflare-Types dürfen raus, wenn alles ohne sie läuft.
2. **Entry `worker/src/node/main.ts`**: `node:http`-Server auf `HOST`/`PORT` (Default `127.0.0.1:8787`). Node-Request → Web-`Request` → `handle(request, env)` → Response streamen (auch SSE bzw. Streaming-Antworten des MCP-Handlers).
   - `env` aus `process.env` plus Shims bauen.
   - Öffentliche URL aus `PUBLIC_BASE_URL` (Pflicht), damit `url.origin` bzw. https korrekt sind, obwohl intern http.
   - Client-IP: `X-Forwarded-For` nur vertrauen, wenn die direkte Gegenstelle in `TRUSTED_PROXIES` liegt (Default 127.0.0.1, ::1, Docker-Bridge); dieses Ergebnis ersetzt `CF-Connecting-IP`.
   - Graceful shutdown.
   - Prüfen, ob `createMcpHandler` aus `agents/mcp/server` unter Node funktioniert; falls nicht, durch den Web-Standard-Streamable-HTTP-Transport aus `@modelcontextprotocol/server` ersetzen.
3. **Scripts:**
   - `npm run build` (tsc oder esbuild nach `dist/`), `npm start`, `npm run dev` (tsx watch).
   - `scripts/keys.mjs` auf die lokale SQLite umstellen (Owner-Bearer-Key `fsk_…` anlegen und auflisten), für lokale Tests ohne OAuth.
4. **Docker:**
   - `docker/mcp-server/Dockerfile`: multi-stage, `node:24-slim`, non-root, `DATA_DIR=/data`, Healthcheck auf `/healthz` (neuer Endpoint, ohne Auth, liefert nur `ok`).
   - `docker-compose.yml` im Repo-Root: Service `mcp-server`, Port nur `127.0.0.1:8787`, Volume `./data:/data`, `env_file: .env`.
   - `.env.example` mit allen Variablen (ohne Werte bzw. mit Platzhaltern, kommentiert).
5. **Umbenennen**, wo es nach außen sichtbar ist: Default-Base-URL `https://inbox.varialbe.xyz`, Server-Name `inbox-mcp`. Den Rest von flatsearch nicht unnötig anfassen.
6. README-Abschnitt „Lokal starten“ (Node und Docker).

## Akzeptanz
- `npm test` (alle bestehenden 270 plus neue Shim-Tests: Alarm überlebt Neustart, KV-TTL, D1-Batch-Rollback) und `npm run typecheck` grün.
- `npm run build && PUBLIC_BASE_URL=http://localhost:8787 npm start` startet:
  - `curl -i localhost:8787/mcp` liefert 401 mit `WWW-Authenticate … resource_metadata=…`.
  - `/.well-known/oauth-authorization-server` liefert JSON.
  - `/healthz` liefert ok.
- Mit einem per `npm run keys` erzeugten Key klappt ein MCP-`initialize` plus `tools/list` per curl (Streamable HTTP).
- `sg docker -c "docker compose build mcp-server"` baut, und der Container startet mit denselben curl-Checks.

Nicht anfassen: `src/oauth.ts` (Login- und Invite-Logik macht Task B), `src/owner.ts`, alles unter `src/login/` (Task C).

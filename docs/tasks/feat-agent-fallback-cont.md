# Task E2 – Fortsetzung (feat/agent-fallback)

Der erste Lauf endete, während `docker compose build agent-runner egress-proxy` im Hintergrund lief. Kurz darauf war außerdem die Festplatte voll; das ist behoben, es sind jetzt über 10 GB frei. Der bisherige Stand liegt **unkommittet** im Worktree.

1. Prüfe zuerst alle neuen bzw. geänderten Dateien auf Vollständigkeit; durch die volle Platte können Dateien abgeschnitten sein.
2. Führe die Aufgabe aus `docs/tasks/feat-agent-fallback.md` zu Ende.
3. **Docker-Builds und den Smoke-Test im Vordergrund ausführen**, nicht als Hintergrund-Task, und auf das Ende warten.
4. Halte das Image klein: `node:24-slim` als Basis, keine unnötigen Pakete. Platz ist knapp; räume nach dem Build mit `docker builder prune -f` auf.
5. Am Ende: `npm test`, `npm run typecheck` und `npm run build` im Ordner `worker`, `docker compose build agent-runner egress-proxy`, `scripts/agent-smoke.sh`. Alles grün committen auf `feat/agent-fallback` (nicht pushen).

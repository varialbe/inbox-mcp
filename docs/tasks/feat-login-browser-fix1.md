# Task C – Review-Fixes Runde 1 (feat/login-browser)

Review von Claude. Bitte alle Punkte umsetzen, Tests und Smoke-Test grün halten, auf `feat/login-browser` committen.

1. **KRITISCH – CDP-Forwarder und DNS-Rebinding** (`docker/browser/control.py`):
   - Der Forwarder schreibt jeden `Host` auf `127.0.0.1:<port>` um, und Chrome läuft mit `--remote-allow-origins=*`. Damit ist Chromes Host-Prüfung gegen DNS-Rebinding ausgehebelt: Eine Webseite im selben Chrome kann per Rebinding auf `localhost:9222` die `webSocketDebuggerUrl` lesen und sich verbinden, also vollen Zugriff auf alle Sessions bekommen.
   - Fix:
     - `--remote-allow-origins=*` **entfernen**. Playwright `connectOverCDP` sendet keinen `Origin` und braucht das nicht; per Smoke-Test verifizieren.
     - Forwarder: Requests nur annehmen, wenn `Host` exakt in `CDP_ALLOWED_HOSTS` steht (env, Default `browser:9222,inbox-browser:9222`). Sonst 403.
     - Requests mit `Origin`-Header immer ablehnen (403).
     - Der Forwarder soll nicht auf Loopback lauschen, sondern nur auf der Container-IP im Netz `internal`. Hostname auflösen bzw. `CDP_BIND` env; wenn das zu fummelig ist, wenigstens Loopback-Peers (127.0.0.0/8) ablehnen.
     - Unit-Tests für die Host- und Origin-Prüfung (Python, z. B. `docker/browser/test_control.py` mit unittest, im Smoke-Skript oder per `python3 -m unittest` ausführbar).
2. **Sandbox** (`CHROME_NO_SANDBOX` darf nicht Default true sein):
   - Chrome rendert hier fremde Webseiten. Bring Chrome im Container **mit** Sandbox zum Laufen. Optionen:
     - Setuid-Sandbox-Helper von google-chrome (`/opt/google/chrome/chrome-sandbox`, root:root 4755, ohne `no-new-privileges`).
     - Ein Chrome-Seccomp-Profil (`security_opt: seccomp=…`), das `unshare`/`clone` mit User-Namespaces erlaubt.
   - Default `CHROME_NO_SANDBOX=false`. Smoke-Test prüft, dass Chrome ohne `--no-sandbox` läuft (`ps` bzw. `/status` meldet `sandbox: true`).
   - Falls es auf diesem Host wirklich nicht geht: genau dokumentieren, warum, und welche Host-Einstellung nötig wäre.
3. **VNC-WebSocket-Origin** (`worker/src/login/vncProxy.ts`): Upgrade nur, wenn der `Origin`-Header exakt dem Origin von `PUBLIC_BASE_URL` entspricht (Dependency `expectedOrigin`). Sonst 403. Test dazu.
4. Commit bitte ohne die lokale `AGENTS.md`-Änderung (die kommt über main).

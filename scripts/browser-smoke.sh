#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

export BROWSER_CONTROL_TOKEN="${BROWSER_CONTROL_TOKEN:-smoke-token-$(date +%s)}"
mkdir -p data/browser-profile

cleanup() {
  docker compose down --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "1. Starting browser container..."
docker compose up -d browser

CONTAINER_ID="$(docker compose ps -q browser)"
IMAGE_NAME="$(docker inspect -f '{{.Config.Image}}' "$CONTAINER_ID")"
INTERNAL_NET="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$CONTAINER_ID" | grep internal | head -n1)"

if [ -z "$INTERNAL_NET" ]; then
  echo "Failed to detect internal Docker network for browser container" >&2
  exit 1
fi

run_internal() {
  docker run --rm --network "$INTERNAL_NET" \
    -e CONTROL_TOKEN="$BROWSER_CONTROL_TOKEN" \
    --entrypoint python3 \
    "$IMAGE_NAME" -c "$1"
}

echo "Waiting for browser Control API (http://browser:7000/status)..."
run_internal '
import os, time, urllib.request
tok = os.environ["CONTROL_TOKEN"]
for _ in range(40):
    try:
        req = urllib.request.Request("http://browser:7000/status", headers={"X-Control-Token": tok})
        with urllib.request.urlopen(req, timeout=2) as r:
            if r.status == 200:
                print(r.read().decode())
                raise SystemExit(0)
    except Exception:
        time.sleep(0.5)
raise SystemExit("Control API did not become ready")
'

echo "1b. Switching to /mode login..."
run_internal '
import json, os, urllib.request
tok = os.environ["CONTROL_TOKEN"]
req = urllib.request.Request(
    "http://browser:7000/mode",
    data=json.dumps({"mode": "login"}).encode(),
    headers={"Content-Type": "application/json", "X-Control-Token": tok},
    method="POST",
)
with urllib.request.urlopen(req, timeout=15) as r:
    assert r.status == 200, r.status
    data = json.loads(r.read().decode())
    assert data["mode"] == "login", data
    assert data["running"] is True, data
    print("mode=login:", data)
'

echo "2. Verifying port 9222 does NOT respond in login mode..."
run_internal '
import socket
try:
    s = socket.create_connection(("browser", 9222), timeout=2)
    s.close()
    raise SystemExit("ERROR: port 9222 accepted a connection in login mode!")
except OSError:
    print("OK: browser:9222 refused connection in login mode")
'

echo "3. Switching to /mode service..."
run_internal '
import json, os, urllib.request
tok = os.environ["CONTROL_TOKEN"]
req = urllib.request.Request(
    "http://browser:7000/mode",
    data=json.dumps({"mode": "service"}).encode(),
    headers={"Content-Type": "application/json", "X-Control-Token": tok},
    method="POST",
)
with urllib.request.urlopen(req, timeout=20) as r:
    assert r.status == 200, r.status
    data = json.loads(r.read().decode())
    assert data["mode"] == "service", data
    assert data["running"] is True, data
    print("mode=service:", data)
'

echo "4. Verifying http://browser:9222/json/version responds..."
run_internal '
import json, urllib.request
with urllib.request.urlopen("http://browser:9222/json/version", timeout=5) as r:
    assert r.status == 200, r.status
    data = json.loads(r.read().decode())
    assert "webSocketDebuggerUrl" in data, data
    print("CDP version:", data.get("Browser"), data.get("webSocketDebuggerUrl"))
'

echo "5. Opening https://www.wg-gesucht.de/ via /open -> 200..."
run_internal '
import json, os, urllib.request
tok = os.environ["CONTROL_TOKEN"]
req = urllib.request.Request(
    "http://browser:7000/open",
    data=json.dumps({"url": "https://www.wg-gesucht.de/"}).encode(),
    headers={"Content-Type": "application/json", "X-Control-Token": tok},
    method="POST",
)
with urllib.request.urlopen(req, timeout=15) as r:
    assert r.status == 200, r.status
    print("open:", r.read().decode())
'

echo "Smoke test passed."

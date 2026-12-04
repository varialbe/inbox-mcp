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

echo "0. Running Python unit tests for control.py..."
python3 -m unittest discover -s docker/browser -v

echo "1. Building and starting browser container..."
docker compose up -d --build browser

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
import json, os, time, urllib.request
tok = os.environ["CONTROL_TOKEN"]
for _ in range(40):
    try:
        req = urllib.request.Request("http://browser:7000/status", headers={"X-Control-Token": tok})
        with urllib.request.urlopen(req, timeout=2) as r:
            if r.status == 200:
                data = json.loads(r.read().decode())
                assert data.get("sandbox") is True, data
                print(json.dumps(data))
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
    assert data.get("sandbox") is True, data
    print("mode=login:", data)
'

echo "1c. Verifying Chrome runs with sandbox enabled (no --no-sandbox)..."
docker exec "$CONTAINER_ID" python3 -c '
import subprocess
out = subprocess.check_output(["ps", "-eo", "comm=,args="], text=True)
chrome_lines = [line for line in out.splitlines() if line.lstrip().startswith(("chrome", "google-chrome"))]
assert chrome_lines, f"No Chrome processes found in:\n{out}"
for line in chrome_lines:
    assert "--no-sandbox" not in line, f"Unexpected --no-sandbox in: {line}"
    assert "--remote-allow-origins=" not in line, f"Unexpected --remote-allow-origins in: {line}"
print(f"OK: {len(chrome_lines)} Chrome process(es) running with sandbox")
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
    assert data.get("sandbox") is True, data
    print("mode=service:", data)
'

echo "3b. Verifying Chrome in service mode has sandbox enabled and no --remote-allow-origins..."
docker exec "$CONTAINER_ID" python3 -c '
import socket, subprocess
out = subprocess.check_output(["ps", "-eo", "comm=,args="], text=True)
chrome_lines = [line for line in out.splitlines() if line.lstrip().startswith(("chrome", "google-chrome"))]
assert chrome_lines, f"No Chrome processes found in:\n{out}"
for line in chrome_lines:
    assert "--no-sandbox" not in line, f"Unexpected --no-sandbox in: {line}"
    assert "--remote-allow-origins=" not in line, f"Unexpected --remote-allow-origins in: {line}"
try:
    s = socket.create_connection(("127.0.0.1", 9222), timeout=2)
    s.close()
    raise SystemExit("ERROR: 127.0.0.1:9222 accepted a connection inside container!")
except OSError:
    print("OK: 127.0.0.1:9222 is not listening inside container, sandbox active")
'

echo "4. Verifying CDP Host/Origin checks and WebSocket handshake on http://browser:9222..."
run_internal '
import base64, http.client, json, os, socket, struct, urllib.parse

def raw_http(host_header, extra=""):
    with socket.create_connection(("browser", 9222), timeout=5) as s:
        s.sendall(f"GET /json/version HTTP/1.1\r\nHost: {host_header}\r\n{extra}Connection: close\r\n\r\n".encode())
        chunks = []
        while True:
            d = s.recv(4096)
            if not d:
                break
            chunks.append(d)
    return b"".join(chunks).decode("latin-1")

bad_host = raw_http("localhost:9222")
assert bad_host.startswith("HTTP/1.1 403 Forbidden"), bad_host
bad_origin = raw_http("browser:9222", "Origin: https://evil.example\r\n")
assert bad_origin.startswith("HTTP/1.1 403 Forbidden"), bad_origin

conn = http.client.HTTPConnection("browser", 9222, timeout=5)
conn.request("GET", "/json/version")
r = conn.getresponse()
assert r.status == 200, r.status
data = json.loads(r.read().decode())
conn.close()
ws_url = data["webSocketDebuggerUrl"]
assert ws_url.startswith("ws://browser:9222/"), data
print("CDP version:", data.get("Browser"), ws_url)

parsed = urllib.parse.urlparse(ws_url)
key = base64.b64encode(os.urandom(16)).decode()

# WebSocket upgrade WITH Origin header must be rejected with 403
with socket.create_connection(("browser", 9222), timeout=5) as s:
    req = (
        f"GET {parsed.path} HTTP/1.1\r\n"
        "Host: browser:9222\r\n"
        "Origin: https://evil.example\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    s.sendall(req.encode())
    resp = s.recv(4096).decode("latin-1")
    assert resp.startswith("HTTP/1.1 403 Forbidden"), resp

# WebSocket upgrade WITHOUT Origin (same as Playwright connectOverCDP) must succeed
with socket.create_connection(("browser", 9222), timeout=5) as s:
    req = (
        f"GET {parsed.path} HTTP/1.1\r\n"
        "Host: browser:9222\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    s.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    head, rest = buf.split(b"\r\n\r\n", 1)
    assert head.startswith(b"HTTP/1.1 101 "), head

    payload = json.dumps({"id": 1, "method": "Browser.getVersion"}).encode("utf-8")
    mask = os.urandom(4)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    frame = bytes([0x81, 0x80 | len(payload)]) + mask + masked
    s.sendall(frame)

    while len(rest) < 2:
        rest += s.recv(4096)
    length = rest[1] & 0x7F
    idx = 2
    if length == 126:
        while len(rest) < 4:
            rest += s.recv(4096)
        length = struct.unpack("!H", rest[2:4])[0]
        idx = 4
    while len(rest) < idx + length:
        rest += s.recv(4096)
    msg = json.loads(rest[idx:idx + length].decode("utf-8"))
    assert msg.get("id") == 1 and "product" in msg.get("result", {}), msg
    print("CDP WebSocket Browser.getVersion OK:", msg["result"]["product"])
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

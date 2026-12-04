#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

mkdir -p data/agent-auth/codex data/agent-auth/agy data/server data/browser-profile

MOCK_BROWSER_CID=""

cleanup() {
  if [ -n "$MOCK_BROWSER_CID" ]; then
    docker rm -f "$MOCK_BROWSER_CID" >/dev/null 2>&1 || true
  fi
  docker compose down --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "0. Verifying compose network topology..."
docker compose config --format json | node -e '
  const cfg = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const nets = (svc) => Object.keys(cfg.services[svc].networks || {}).sort();
  const assertEq = (a, b, label) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      throw new Error(`${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
    }
  };
  assertEq(nets("agent-runner"), ["agentnet"], "agent-runner networks");
  assertEq(nets("egress-proxy"), ["agentnet", "egress"], "egress-proxy networks");
  assertEq(nets("mcp-server"), ["agentnet", "egress", "internal"], "mcp-server networks");
  assertEq(cfg.networks.agentnet.internal, true, "agentnet.internal");
  console.log("OK: compose network isolation verified");
'

echo "1. Building agent-runner and egress-proxy..."
docker compose build agent-runner egress-proxy

echo "2. Starting egress-proxy..."
docker compose up -d --no-deps egress-proxy

echo "3. Waiting for egress-proxy readiness..."
sleep 2

echo "3b. Verifying live container network attachments..."
PROXY_CID="$(docker compose ps -q egress-proxy)"
PROXY_NETS="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$PROXY_CID")"
if printf '%s\n' "$PROXY_NETS" | grep -qE '_internal$'; then
  echo "ERROR: egress-proxy must NOT be attached to the internal network!" >&2
  exit 1
fi
if ! printf '%s\n' "$PROXY_NETS" | grep -qE '_agentnet$'; then
  echo "ERROR: egress-proxy must be attached to agentnet!" >&2
  exit 1
fi

INTERNAL_NET="$(docker network ls --format '{{.Name}}' | grep -E '_internal$' | head -n1 || true)"
if [ -n "$INTERNAL_NET" ]; then
  RUNNER_IMAGE="$(docker compose images -q agent-runner)"
  MOCK_BROWSER_CID="$(docker run -d --rm --network "$INTERNAL_NET" \
    --network-alias browser --network-alias browser-internal \
    --entrypoint node "$RUNNER_IMAGE" -e '
      const net = require("node:net");
      for (const port of [9222, 6080, 7000]) {
        net.createServer((s) => s.end()).listen(port, "0.0.0.0");
      }
      setInterval(() => {}, 60000);
    ')"
  sleep 1
fi

echo "4. Verifying runner isolation, env hygiene, browser unreachability, and egress-proxy allowlist..."
docker compose run --rm --no-deps --entrypoint sh agent-runner -c '
  set -eu

  echo "4a. Checking non-root user and read-only root filesystem..."
  test "$(id -u)" -ne 0
  if touch /etc/ro-check 2>/dev/null; then
    echo "ERROR: root filesystem is writable!" >&2
    exit 1
  fi
  echo "OK: running as uid=$(id -u) with read-only rootfs"

  echo "4b. Checking no cookies, platform credentials, or server secrets in runner env..."
  if env | grep -qiE "COOKIE|ACCOUNT_ENC_KEY|BROWSER_CONTROL_TOKEN|TELEGRAM_BOT_TOKEN|OWNER_PASSWORD_HASH|OWNER_TOTP_SECRET"; then
    echo "ERROR: unexpected credential/secret found in runner env!" >&2
    exit 1
  fi
  echo "OK: no cookies or server credentials in runner env"

  echo "4c. Checking codex, agy, and safe-browse-mcp presence..."
  codex --version
  agy --version
  node --check /app/safe-browse-mcp.mjs
  node --check /app/runner.mjs
  echo "OK: codex, agy, safe-browse-mcp, and runner verified"

  echo "4d. Checking runner is only on agentnet (172.30.99.0/24) and browser endpoints are NOT reachable..."
  node -e '\''
    const net = require("node:net");
    const os = require("node:os");
    const addrs = Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === "IPv4").map((i) => i.address);
    if (addrs.length !== 1 || !addrs[0].startsWith("172.30.99.")) {
      throw new Error(`Expected single IPv4 address in 172.30.99.0/24, got ${JSON.stringify(addrs)}`);
    }
    console.log("OK: runner IPv4:", addrs[0]);
    const targets = [
      ["browser-internal", 9222],
      ["browser", 9222],
      ["browser", 6080],
      ["browser", 7000],
    ];
    Promise.all(targets.map(([host, port]) => new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port, timeout: 2000 });
      sock.on("connect", () => {
        sock.destroy();
        reject(new Error(`Unexpectedly connected to ${host}:${port}`));
      });
      sock.on("timeout", () => {
        sock.destroy();
        resolve(`blocked(timeout) ${host}:${port}`);
      });
      sock.on("error", (err) => {
        resolve(`blocked(${err.code || err.message}) ${host}:${port}`);
      });
    }))).then((results) => {
      for (const r of results) console.log("OK:", r);
    }).catch((err) => {
      console.error("ERROR:", err.message);
      process.exit(1);
    });
  '\''

  echo "4e. Checking blocked platform domains via proxy..."
  for blocked in "https://www.wg-gesucht.de/" "https://www.kleinanzeigen.de/" "https://www.immobilienscout24.de/"; do
    if curl -sSI --max-time 10 "$blocked" >/dev/null 2>&1; then
      echo "ERROR: $blocked was reachable through egress-proxy!" >&2
      exit 1
    fi
    echo "OK: blocked $blocked"
  done

  echo "4f. Checking allowlisted model endpoint connectivity (no model call)..."
  code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 15 "https://chatgpt.com/?smoke_query_test=should_not_be_logged")
  echo "chatgpt.com HTTP status via egress-proxy: $code"
  test "$code" -ge 200 && test "$code" -lt 500
'

echo "5. Checking Squid logs strip query strings..."
if docker compose logs egress-proxy | grep -q "should_not_be_logged"; then
  echo "ERROR: query string appeared in egress-proxy logs!" >&2
  exit 1
fi
echo "OK: query strings stripped from egress-proxy logs"

echo "Agent fallback smoke test passed."

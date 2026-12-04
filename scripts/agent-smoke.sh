#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

mkdir -p data/agent-auth/codex data/agent-auth/agy data/server data/browser-profile

cleanup() {
  docker compose down --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "1. Building agent-runner and egress-proxy..."
docker compose build agent-runner egress-proxy

echo "2. Starting egress-proxy..."
docker compose up -d --no-deps egress-proxy

echo "3. Waiting for egress-proxy readiness..."
sleep 2

echo "4. Verifying runner isolation, env hygiene, and egress-proxy allowlist..."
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

  echo "4d. Checking blocked platform domains via proxy..."
  for blocked in "https://www.wg-gesucht.de/" "https://www.kleinanzeigen.de/" "https://www.immobilienscout24.de/"; do
    if curl -sSI --max-time 10 "$blocked" >/dev/null 2>&1; then
      echo "ERROR: $blocked was reachable through egress-proxy!" >&2
      exit 1
    fi
    echo "OK: blocked $blocked"
  done

  echo "4e. Checking allowlisted model endpoint connectivity (no model call)..."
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

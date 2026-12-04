#!/bin/sh
set -eu

HOME_DIR="${HOME:-/home/runner}"
CODEX_DIR="${CODEX_HOME:-$HOME_DIR/.codex}"
AGY_CLI_DIR="$HOME_DIR/.gemini/antigravity-cli"
AGY_CFG_DIR="$HOME_DIR/.gemini/config"

mkdir -p "$CODEX_DIR" "$AGY_CLI_DIR" "$AGY_CFG_DIR"

# Always install the immutable image-baked configs into tmpfs; never accept host config.toml.
cp /etc/agent-runner/codex-config.toml "$CODEX_DIR/config.toml"
cp /etc/agent-runner/agy-settings.json "$AGY_CLI_DIR/settings.json"
cp /etc/agent-runner/agy-mcp-config.json "$AGY_CFG_DIR/mcp_config.json"

# Copy only login credentials from read-only mounts into tmpfs.
if [ -f /auth/codex/auth.json ]; then
  cp /auth/codex/auth.json "$CODEX_DIR/auth.json"
  chmod 0600 "$CODEX_DIR/auth.json"
fi

if [ -d /auth/agy ]; then
  for item in /auth/agy/*; do
    [ -e "$item" ] || continue
    base="$(basename "$item")"
    case "$base" in
      settings.json|mcp_config.json) continue ;;
    esac
    cp -R "$item" "$AGY_CLI_DIR/$base" 2>/dev/null || true
  done
fi

exec "$@"

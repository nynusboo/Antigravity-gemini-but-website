#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_BIN="$REPO_ROOT/target/release/agy-theme"
BRIDGE_SERVER="${HOME}/.gemini/config/plugins/tailscale-bridge/bin/server.mjs"
BRIDGE_LOG="${HOME}/.gemini/config/plugins/tailscale-bridge/daemon.log"

RELAUNCH_AGY=0
if [ "${1:-}" = "--relaunch" ]; then
  RELAUNCH_AGY=1
fi

echo "=== Antigravity — Gemini Web Composer & Theme Engine (macOS / Unix) ==="

# 1. Ensure Rust theme engine is built & running
if [ ! -x "$CLI_BIN" ]; then
  echo "[1/3] Building Rust release binaries..."
  (cd "$REPO_ROOT" && cargo build --release)
  "$CLI_BIN" --root "$REPO_ROOT" build
fi

echo "[1/3] Starting Rust Theme Engine daemon (127.0.0.1:47821)..."
"$CLI_BIN" --root "$REPO_ROOT" start

# 2. Ensure Local Bridge & Gemini Web backend is running on 127.0.0.1:8788
if [ ! -f "$BRIDGE_SERVER" ]; then
  echo "[2/3] Installing tailscale-bridge plugin into ~/.gemini/config/plugins/tailscale-bridge..."
  "$REPO_ROOT/scripts/sync_plugin.sh" --to-local
fi

if curl -fsS "http://127.0.0.1:8788/health" >/dev/null 2>&1; then
  echo "[2/3] Local Bridge already listening on http://127.0.0.1:8788"
else
  echo "[2/3] Starting Local Bridge daemon on http://127.0.0.1:8788..."
  nohup node "$BRIDGE_SERVER" --daemon </dev/null >>"$BRIDGE_LOG" 2>&1 &
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:8788/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
fi

# 3. Launch or check Antigravity with --remote-debugging-port=0
if [ "$(uname -s)" = "Darwin" ]; then
  PORT_FILE="${HOME}/Library/Application Support/Antigravity/DevToolsActivePort"
  PORT_FILE_LOWER="${HOME}/Library/Application Support/antigravity/DevToolsActivePort"
  if [ "$RELAUNCH_AGY" -eq 1 ]; then
    echo "[3/3] Relaunching Antigravity with --remote-debugging-port=0..."
    osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
    for _ in $(seq 1 25); do
      if ! pgrep -x "Antigravity" >/dev/null 2>&1 && ! pgrep -f "Antigravity.app/Contents/" >/dev/null 2>&1; then
        break
      fi
      sleep 0.3
    done
    open -a "/Applications/Antigravity.app" --args --remote-debugging-port=0
  elif ! pgrep -x "Antigravity" >/dev/null 2>&1 && ! pgrep -f "Antigravity.app/Contents/" >/dev/null 2>&1; then
    echo "[3/3] Launching Antigravity with --remote-debugging-port=0..."
    open -a "/Applications/Antigravity.app" --args --remote-debugging-port=0
  elif [ -f "$PORT_FILE" ] || [ -f "$PORT_FILE_LOWER" ]; then
    echo "[3/3] Antigravity is running with CDP active."
  else
    echo "[3/3] Antigravity is currently running WITHOUT --remote-debugging-port=0."
    echo "      To inject the Theme Engine & Gemini Web Composer UI, quit Antigravity (Cmd+Q) and run:"
    echo "      open -a \"/Applications/Antigravity.app\" --args --remote-debugging-port=0"
    echo "      (or re-run: $0 --relaunch)"
  fi
fi

echo ""
"$CLI_BIN" --root "$REPO_ROOT" status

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

# 1. Ensure Rust theme engine is built
if [ ! -x "$CLI_BIN" ]; then
  echo "[1/3] Building Rust release binaries..."
  (cd "$REPO_ROOT" && cargo build --release)
  "$CLI_BIN" --root "$REPO_ROOT" build
fi

# 2. Ensure tailscale-bridge plugin is installed
if [ ! -f "$BRIDGE_SERVER" ]; then
  echo "[2/3] Installing tailscale-bridge plugin into ~/.gemini/config/plugins/tailscale-bridge..."
  "$REPO_ROOT/scripts/sync_plugin.sh" --to-local
fi

if [ "$(uname -s)" = "Darwin" ] && [ "$RELAUNCH_AGY" -eq 1 ]; then
  echo "[1/3] Shutting down stale Local Bridge (if any) and quitting Antigravity..."
  curl -fsS -X POST "http://127.0.0.1:8788/_internal/shutdown" >/dev/null 2>&1 || true
  osascript -e 'tell application "Antigravity" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 25); do
    if ! pgrep -x "Antigravity" >/dev/null 2>&1 && ! pgrep -f "Antigravity.app/Contents/" >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done

  echo "[2/3] Starting Rust Theme Engine daemon (127.0.0.1:47821)..."
  "$CLI_BIN" --root "$REPO_ROOT" start

  echo "[3/3] Launching Antigravity with --remote-debugging-port=0..."
  open -a "/Applications/Antigravity.app" --args --remote-debugging-port=0

  # Wait up to 6s for Antigravity's built-in MCP server to start Local Bridge on 127.0.0.1:8788
  BRIDGE_UP=0
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:8788/health" >/dev/null 2>&1; then
      BRIDGE_UP=1
      break
    fi
    sleep 0.2
  done
  if [ "$BRIDGE_UP" -eq 0 ]; then
    echo "      MCP bridge not yet listening; starting fallback Local Bridge daemon..."
    nohup node "$BRIDGE_SERVER" --daemon </dev/null >>"$BRIDGE_LOG" 2>&1 &
    for _ in $(seq 1 20); do
      if curl -fsS "http://127.0.0.1:8788/health" >/dev/null 2>&1; then
        break
      fi
      sleep 0.2
    done
  fi
else
  echo "[1/3] Starting Rust Theme Engine daemon (127.0.0.1:47821)..."
  "$CLI_BIN" --root "$REPO_ROOT" start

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

  if [ "$(uname -s)" = "Darwin" ]; then
    PORT_FILE="${HOME}/Library/Application Support/Antigravity/DevToolsActivePort"
    PORT_FILE_LOWER="${HOME}/Library/Application Support/antigravity/DevToolsActivePort"
    if ! pgrep -x "Antigravity" >/dev/null 2>&1 && ! pgrep -f "Antigravity.app/Contents/" >/dev/null 2>&1; then
      echo "[3/3] Launching Antigravity with --remote-debugging-port=0..."
      open -a "/Applications/Antigravity.app" --args --remote-debugging-port=0
    elif [ -f "$PORT_FILE" ] || [ -f "$PORT_FILE_LOWER" ]; then
      echo "[3/3] Antigravity is running with CDP active."
    else
      echo "[3/3] Antigravity is currently running WITHOUT --remote-debugging-port=0."
      echo "      To inject the Gemini Web Composer UI, quit Antigravity (Cmd+Q) and run:"
      echo "      open -a \"/Applications/Antigravity.app\" --args --remote-debugging-port=0"
      echo "      (or re-run: $0 --relaunch)"
    fi
  fi
fi

echo ""
"$CLI_BIN" --root "$REPO_ROOT" status

#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_PLUGIN="$REPO_ROOT/plugins/tailscale-bridge"
CONFIG_ROOT="${HOME}/.gemini/config"
LOCAL_PLUGIN="$CONFIG_ROOT/plugins/tailscale-bridge"

DIRECTION="ToLocal"
SKIP_HOOK=0

while [ $# -gt 0 ]; do
  case "$1" in
    --to-local|ToLocal)
      DIRECTION="ToLocal"
      ;;
    --to-repo|ToRepo)
      DIRECTION="ToRepo"
      ;;
    --skip-hook|-SkipHook)
      SKIP_HOOK=1
      ;;
    -Direction)
      shift
      DIRECTION="${1:-ToLocal}"
      ;;
    -h|--help)
      echo "Usage: $0 [--to-local|--to-repo] [--skip-hook]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

SOURCE_FILES=(
  "plugin.json"
  "mcp_config.json"
  "hooks.json"
  "policy.json"
  "assets/logo.svg"
  "bin/agy_orchestrator.mjs"
  "bin/agy_power.mjs"
  "bin/agy_tools.mjs"
  "bin/gemini_browser.mjs"
  "bin/server.mjs"
  "bin/sync_context_hook.mjs"
  "bin/win_ctl.ps1"
)

if [ "$DIRECTION" = "ToRepo" ]; then
  SRC_ROOT="$LOCAL_PLUGIN"
  DST_ROOT="$REPO_PLUGIN"
else
  SRC_ROOT="$REPO_PLUGIN"
  DST_ROOT="$LOCAL_PLUGIN"
fi

if [ ! -d "$SRC_ROOT" ]; then
  echo "[sync_plugin] Error: source directory not found: $SRC_ROOT" >&2
  exit 1
fi

COPIED=0
for rel in "${SOURCE_FILES[@]}"; do
  src="$SRC_ROOT/$rel"
  dst="$DST_ROOT/$rel"
  if [ ! -f "$src" ]; then
    echo "[sync_plugin] Warning: skipping missing file: $src" >&2
    continue
  fi
  mkdir -p "$(dirname "$dst")"
  cp -f "$src" "$dst"
  COPIED=$((COPIED + 1))
done

echo "[sync_plugin] Synced $COPIED files ($DIRECTION): $SRC_ROOT -> $DST_ROOT"

if [ "$DIRECTION" = "ToLocal" ] && [ "$SKIP_HOOK" -eq 0 ]; then
  HOOKS_FILE="$CONFIG_ROOT/hooks.json"
  HOOK_SCRIPT="$LOCAL_PLUGIN/bin/sync_context_hook.mjs"
  mkdir -p "$CONFIG_ROOT"
  node - "$HOOKS_FILE" "$HOOK_SCRIPT" <<'EOF'
const fs = require("node:fs");
const [hooksFile, hookScript] = process.argv.slice(2);
let hooksObj = {};
if (fs.existsSync(hooksFile)) {
  try {
    const raw = fs.readFileSync(hooksFile, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        hooksObj = parsed;
      }
    }
  } catch (err) {
    console.error("[sync_plugin] Warning: existing hooks.json invalid, preserving backup.");
    fs.copyFileSync(hooksFile, `${hooksFile}.bak`);
  }
}
hooksObj["gemini-web-context-sync"] = {
  PreInvocation: [
    {
      type: "command",
      command: `node "${hookScript}"`,
      timeout: 5,
    },
  ],
};
fs.writeFileSync(hooksFile, JSON.stringify(hooksObj, null, 2) + "\n", "utf8");
console.log(`[sync_plugin] Updated PreInvocation hook: ${hooksFile} -> ${hookScript}`);
EOF
fi

# Antigravity — Gemini Web Composer & Tailscale Bridge Mod

Use **Gemini Website** directly inside the **Antigravity** chat flow — complete with agentic tool execution, live plan checklists, inline diff previews, `@mention` workspace context, file attachments, automatic 2-way conversation context sync, a **Tailscale HTTPS Bridge** MCP App, and the lightweight **Tawa Rust Edition** custom theme engine underneath — all without modifying Antigravity's core `app.asar`.

> **Credits & Upstream Base (MIT License)**
> - **This Mod (Gemini Web Composer + Tailscale Bridge Plugin):** Copyright (c) 2026 **Asa** (MIT License).
> - **Original Base Mod (Theme Engine & Tawa Rust Edition):** Built on top of [furinamikuvn/antigravity-custom-theme-mod](https://github.com/furinamikuvn/antigravity-custom-theme-mod) by **furinamikuvn (Nukumizu)** (MIT License), originally derived from [giakiet22102006/antigravity-custom-theme-skill](https://github.com/giakiet22102006/antigravity-custom-theme-skill) (MIT License).

---

## Demo

### Gemini Web Composer in Action

https://github.com/user-attachments/assets/fcb6a45e-6afc-42b4-9159-af97243196b0

*(Fallback copy also stored in [`docs/gemini-web-demo.mp4`](docs/gemini-web-demo.mp4).)*

### Theme Engine Preview (Tawa Rust Edition)

![Antigravity Custom Theme Preview](docs/demo.webp)

---

## Key Features

### 1. Gemini Web Composer (`engine/gemini_web_composer.js`)
- **Native-feel inline chat:** Toggle Gemini Website mode right from Antigravity's composer and interleave Gemini Web turns seamlessly inside your current Antigravity conversation.
- **Rich workspace context:** Attach images/files, `@mention` workspace files and folders, pick models, and render full Markdown + syntax-highlighted code blocks.
- **Agentic UI inside the thread:** Live step/plan checklist (`gw-plan-box`), inline diff viewer (`gw-diff`), inline command cards (`gw-inline-cmd`), approval/prompt dock (`gw-prompt-dock`), safe per-turn Stop handling, conversation preservation on toggle, and dual-layer persistence (`localStorage` with `QuotaExceededError` fallback + Local Bridge disk history).

### 2. Tailscale Bridge Plugin & 41 Agent Tools (`plugins/tailscale-bridge/`)
- **11 MCP Tools + Built-in MCP App UI (`aux_pane`):**
  - Bridge & Tunnel: `open_tailscale_bridge`, `tailscale_status`, `tailscale_bridge_toggle`, `tailscale_expose` (`serve` / `funnel`), `tailscale_get_messages`, `tailscale_clear_messages`, `tailscale_rotate_token`.
  - Hidden Chrome CDP control: `gemini_web_launch`, `gemini_web_chat`, `gemini_web_new`, `gemini_web_close`.
- **41 Internal Agent Tools for Gemini Web:**
  - **Files & Code:** `list_dir`, `read_file`, `write_file`, `edit_file`, `multi_edit_file`, `find_files`, `search_text`, `code_intel`, `get_diagnostics`, `git_status_diff`, `revert_hunk`.
  - **Terminal & Background Tasks:** `run_command`, `terminal_session`, `start_background_task`, `manage_background_task`, `read_log_tail`.
  - **Antigravity Integration:** `agy_read_current_chat`, `agy_create_conversation`, `agy_list_conversations`, `agy_get_conversation`, `agy_send_message`, `get_ide_context`, `antigravity_status`, `send_message`, `update_status`, `update_plan`, `ask_question`, `request_plan_approval`.
  - **Orchestration, Safety & Media:** `start_subagent`, `list_checkpoints`, `revert_checkpoint`, `manage_policy`, `manage_hooks`, `manage_schedules`, `manage_artifacts`, `list_skills`, `read_skill`, `read_rules`, `browser_action`, `search_web`, `web_fetch`, `generate_image`.
- **2-Way Context Sync Hook (`sync_context_hook.mjs`):**
  - Runs as an Antigravity `PreInvocation` hook to automatically inject recent Gemini Website turns into Antigravity's context within the same conversation.

### 3. Tawa Rust Edition Theme Engine (`src/`, `engine/core.js`)
- **Ultra-light native Rust daemon (~1.6 MB RAM):** No Node/Python required for the theme engine itself; serves `/assets/*`, `/user_media/*` (with HTTP `Range 206` video streaming & 64 KiB streaming MD5 deduplication), and lazy JS modules (`/engine/*`) over `127.0.0.1:47821`.
- **Zero-jank UI:** `0` global `:has()` selectors, `0` live `backdrop-filter: blur()`, static & live video wallpaper modes, Sketch Reveal, Boot HUD, Custom Greeting, Task Voice, and custom avatars.

---

## Prerequisites & Download Links

| Dependency | Required For | Download Link |
| :--- | :--- | :--- |
| **Antigravity** | Core host application | Installed on your machine |
| **Node.js (v18+ LTS)** | Tailscale Bridge server, MCP tools & `PreInvocation` hook | [Download Node.js](https://nodejs.org/en/download) |
| **Google Chrome** | Hidden CDP browser session for Gemini Website | [Download Google Chrome](https://www.google.com/chrome/) |
| **Tailscale** *(Optional)* | Remote HTTPS access via `tailscale serve` / `tailscale funnel` | [Download Tailscale](https://tailscale.com/download) |
| **Rust Toolchain (`cargo`)** | Building `agy-theme.exe` & `agy-theme-daemon.exe` from source | [Install Rust (`rustup`)](https://rustup.rs/) |
| **Git** | Cloning the repository | [Download Git](https://git-scm.com/downloads) |

---

## Step-by-Step Installation & Usage (macOS / Linux)

### Step 1: Clone the Repository

```bash
git clone https://github.com/nynusboo/Antigravity-gemini-but-website.git
cd Antigravity-gemini-but-website
```

### Step 2: Build the Rust Theme Engine & Lazy HTTP Payload

```bash
cargo build --release
./target/release/agy-theme build
```

*(Optional: run `./scripts/install-unix.sh install` if you want a macOS `LaunchAgent` or Linux `systemd --user` unit to auto-start the theme daemon on login.)*

### Step 3: Install the Tailscale Bridge Plugin, MCP Config & Context Sync Hook

```bash
chmod +x scripts/sync_plugin.sh start-antigravity-mod.command
./scripts/sync_plugin.sh --to-local
```

> **Tips & Security Notes:**
> - **Stock Antigravity Theme by Default:** Custom themes/wallpapers are **disabled by default** (`"themeEnabled": false`), keeping Antigravity's native UI while injecting **Gemini Web Composer**. Set `"themeEnabled": true` in `theme_config.json` if you want custom themes/wallpapers.
> - Pass `--skip-hook` if you do not want to register the `PreInvocation` context sync hook in `~/.gemini/config/hooks.json`.
> - Use `--to-repo` to sync local plugin edits back into the repository.
> - **Safe Funnel Default:** Automatic public Tailscale Funnel remounting is **disabled by default** (`127.0.0.1:8788` local-only). You can still manually enable `serve` or `funnel` via the Tailscale Bridge UI/tool, or set `AGY_AUTO_FUNNEL=1` if you explicitly want continuous public Funnel auto-heal.
> - Override browser binary anytime with `AGY_CHROME_PATH="/path/to/chrome"`.

### Step 4: Launch Everything Together

Double-click **`start-antigravity-mod.command`** in Finder or run from Terminal:

```bash
./start-antigravity-mod.command
```

*(If Antigravity is already open without `--remote-debugging-port=0`, quit it with `Cmd+Q` and run `./start-antigravity-mod.command` — or pass `./start-antigravity-mod.command --relaunch`.)*

### Step 5: Verify Health & Status

```bash
./target/release/agy-theme status
./target/release/agy-theme verify
```

---

## Step-by-Step Installation & Usage (Windows)

### Step 1: Clone the Repository

```powershell
git clone https://github.com/Vumb-VibeCoder/Antigravity-gemini-but-website.git
cd Antigravity-gemini-but-website
```

### Step 2: Build the Rust Theme Engine & Lazy HTTP Payload

```powershell
cargo build --release
.\target\release\agy-theme.exe build
```

*(Optional: run `.\scripts\install-win.ps1` if you also want the theme daemon registered to auto-start on Windows login and auto-add `--remote-debugging-port=0` to your Antigravity shortcut.)*

### Step 3: Install the Tailscale Bridge Plugin, MCP Config & Context Sync Hook

Run the sync script to copy all clean plugin source files (including `mcp_config.json`) into `%USERPROFILE%\.gemini\config\plugins\tailscale-bridge\` and automatically register the `gemini-web-context-sync` `PreInvocation` hook in `%USERPROFILE%\.gemini\config\hooks.json`:

```powershell
powershell -ExecutionPolicy Bypass -File ".\scripts\sync_plugin.ps1" -Direction ToLocal
```

> **Tip:** Pass `-SkipHook` if you do not want to register the `PreInvocation` context sync hook. If you edit plugin files locally and want to sync clean sources back into the repo, run `-Direction ToRepo`.

### Step 4: Launch Everything Together

Double-click or run **`start-antigravity-mod.bat`** from the repository root:

```powershell
.\start-antigravity-mod.bat
```

This starts:
1. `target\release\agy-theme-daemon.exe` (Rust Theme Engine + Lazy HTTP module loader)
2. `node "%USERPROFILE%\.gemini\config\plugins\tailscale-bridge\bin\server.mjs" --daemon` (Local Bridge & Gemini Web backend on `127.0.0.1:8788`)
3. `Antigravity.exe --remote-debugging-port=0`

### Step 5: Sign In to Gemini Website (First-Time Setup)

1. Inside Antigravity, toggle the **Gemini Web** switch in the chat composer (or open the **Tailscale Bridge** panel via the `open_tailscale_bridge` MCP tool and click **Show Chrome**).
2. Sign in to your Google account at `https://gemini.google.com` once in the dedicated Chrome profile (`chrome-profile/`).
3. After signing in, Chrome stays hidden in the background and you can chat directly inside Antigravity's composer.

### Step 6: Optional — Enable Tailscale Remote Access (`serve` / `funnel`)

1. Install and sign in to **[Tailscale](https://tailscale.com/download)**.
2. Open the **Tailscale Bridge** MCP App panel inside Antigravity (`open_tailscale_bridge`).
3. Toggle **Local Bridge**, **Tailscale Serve** (private tailnet HTTPS), or **Tailscale Funnel** (public HTTPS) and copy your Bearer token for external MCP clients.

### Step 7: Verify Health & Status

```powershell
.\target\release\agy-theme.exe status
.\target\release\agy-theme.exe verify
```

A healthy installation reports `PASS` with `themeActive: true`, `hasSelectorCount: 0`, `hasLiveBlurRule: false`, `settingsTriggerPresent: true`, and `composerPresent: true`.

---

## Uninstall

To stop the background theme daemon, remove startup entries, and restore Antigravity's default UI:

```powershell
.\target\release\agy-theme.exe uninstall
```

To also remove the Tailscale Bridge plugin and hook, delete `%USERPROFILE%\.gemini\config\plugins\tailscale-bridge\` and remove the `gemini-web-context-sync` entry from `%USERPROFILE%\.gemini\config\hooks.json`.

---

## Repository Structure

```text
.
├── src/
│   ├── main.rs                  # CLI: build, daemon, start, stop, status, install, uninstall, verify, themes
│   ├── bin/daemon.rs            # Windowless background daemon (agy-theme-daemon.exe)
│   ├── builder.rs               # Lazy HTTP payload builder (themes.json + core.js + lazy modules)
│   ├── media.rs                 # Pure-Rust HTTP Media Server (Range 206, 64 KiB MD5 upload, /engine/*)
│   ├── daemon.rs / cdp.rs       # CDP session manager, target filter, atomic config sync
│   └── ws.rs / md5.rs / sys.rs  # Pure-Rust RFC 6455 WebSocket, RFC 1321 MD5, OS helpers
├── engine/
│   ├── core.js                  # Runtime theme engine (0 :has(), 0 live blur, Boot HUD, Sketch Reveal)
│   ├── gemini_web_composer.js   # Lazy module embedding Gemini Website directly into Antigravity's chat
│   └── mcp_popup.js             # Optional standalone Local Bridge sender popup
├── plugins/
│   └── tailscale-bridge/        # MCP App server, 41 agent tools, hidden Chrome CDP, PreInvocation hook
├── scripts/
│   ├── sync_plugin.sh           # macOS / Linux 2-way plugin sync (--to-local / --to-repo) & hook installer
│   ├── sync_plugin.ps1          # Windows 2-way plugin sync (ToLocal / ToRepo) & PreInvocation hook installer
│   ├── install-win.ps1          # Windows Task Scheduler / shortcut installer wrapper
│   └── install-unix.sh          # macOS / Linux LaunchAgent & systemd wrapper
├── docs/
│   ├── gemini-web-demo.mp4      # Gemini Web Composer walkthrough video
│   └── demo.webp                # Theme Engine animated preview
├── themes/                      # Default presets, assets, and user media directory
├── start-antigravity-mod.command # macOS / Linux one-click launcher (Theme Daemon + Bridge + Antigravity CDP)
├── start-antigravity-mod.bat    # Windows one-click launcher (Theme Daemon + Tailscale Bridge + Antigravity CDP)
├── agy-theme.bat                # Interactive Windows CLI launcher
├── Cargo.toml                   # Rust crate manifest
└── LICENSE                      # MIT License (Vumb-VibeCoder + upstream MIT attributions)
```

---

## License & Credits

Released under the **MIT License** — see [LICENSE](LICENSE) for full details.

- **Gemini Web Composer & Tailscale Bridge Mod (`Antigravity-gemini-but-website`):** Copyright (c) 2026 **Asa** — MIT License.
- **Original Base Theme Engine (`antigravity-custom-theme-mod` — Tawa Rust Edition):** Copyright (c) 2026 **furinamikuvn (Nukumizu)** — [GitHub Repository](https://github.com/furinamikuvn/antigravity-custom-theme-mod) (MIT License).
- **Original Upstream Project (`antigravity-custom-theme-skill`):** Copyright (c) 2026 **giakiet22102006** — [GitHub Repository](https://github.com/giakiet22102006/antigravity-custom-theme-skill) (MIT License).

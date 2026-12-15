<div align="center">

# Agent Deck

**Your pocket Linux workstation for AI coding agents — running 100% locally on Android.**

Run **Antigravity**, **Claude Code**, **Codex**, **Grok**, **OpenCode**, **Hermes Agent**, and a full **Bash terminal** side-by-side inside a self-contained ARM64 Linux + tmux environment right on your phone — with live terminal streaming, real-time Chat v2 with interactive approvals & Antigravity Live Voice, an integrated live Browser tab (`deck-browser`), continuous voice dictation, Git diff review, lock-screen status, and 10 languages.

[![Download APK](https://img.shields.io/badge/Download-APK%20v3.5.1-10B981?style=for-the-badge&logo=android&logoColor=white)](https://github.com/Tends2o/agent-deck-android/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Android%208.0%2B%20(ARM64)-14B8A6?style=for-the-badge&logo=android&logoColor=white)](#install-apk)
[![Agents](https://img.shields.io/badge/AI%20Agents-6%20Harnesses%20%2B%20Bash-3B82F6?style=for-the-badge)](#supported-agents--harnesses)
[![Languages](https://img.shields.io/badge/Languages-10%20%2B%20Auto-FB923C?style=for-the-badge)](#multi-language-support)
[![Privacy](https://img.shields.io/badge/Privacy-100%25%20Local%20%26%20BYOK-A78BFA?style=for-the-badge)](#security--privacy-model)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

<p>
  <a href="https://github.com/Tends2o/agent-deck-android/releases/latest/download/AgentDeck-3.5.1.apk"><b>⬇ Download AgentDeck-3.5.1.apk (ARM64)</b></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Tends2o/agent-deck-android/releases/latest">GitHub Releases &amp; SHA-256</a>
  &nbsp;·&nbsp;
  <a href="#building-from-source">Build from Source</a>
</p>

<br>

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/01-home-dark.png" alt="Agent Deck Home Screen (Dark Theme)" width="250"><br>
      <sub><b>Command Center</b> · 7 Tiles &amp; Live Quotas</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/04-terminal-dock.png" alt="Live PTY Terminal with Key Deck and Voice Dock" width="250"><br>
      <sub><b>Live Terminal</b> · Tactile D-Pad &amp; Key Deck</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/07-chat-view.png" alt="Structured Chat View with Markdown and Tool Steps" width="250"><br>
      <sub><b>Structured Chat</b> · Steps, Code &amp; Export</sub>
    </td>
  </tr>
</table>

</div>

---

## Why Agent Deck?

Modern AI coding agents live in the terminal — yet using them on a phone usually forces an ugly compromise: either rent a remote SSH box and fight flaky mobile connections, or juggle fragile manual shell scripts that break after every update.

**Agent Deck eliminates that tradeoff.** It packages a complete, self-healing Linux workspace, a loopback Node.js/WebSocket orchestration server, and an editorial mobile UI into one standalone Android APK:

- **Zero cloud intermediary** — every agent runs directly on your Android device inside isolated `tmux` sessions that keep working even when your screen turns off or you switch apps.
- **Designed for thumbs, not just keyboards** — swipe between sessions and views, dictate prompts by voice, approve agent actions with one tap, and navigate interactive TUIs with a dedicated D-Pad and Key Deck.
- **Bring Your Own Keys (BYOK) & Zero Telemetry** — zero API keys are baked in, nothing phones home, and optional dictation or agent keys live strictly in local `0600` device storage.

---

## Visual Tour — Every Surface at a Glance

### 1. Command Center, Themes & Multi-Agent Control

Start any agent in one tap, monitor 5-hour and weekly usage gauges at a glance, resume running sessions instantly from the **Continue Working** strip, or open the **Sessions Sidebar** to filter across all 7 workspaces with live `WORKING`, `QUESTION`, and `READY` indicators. Switch seamlessly between **Dark**, **AMOLED**, and **Light** editorial themes.

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/01-home-dark.png" alt="Home Screen Dark Theme" width="250"><br>
      <sub><b>Dark Theme</b> · Architectural 7-Tile Grid</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/02-home-light.png" alt="Home Screen Light Theme" width="250"><br>
      <sub><b>Light Theme</b> · High-Contrast Paper Palette</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/03-sessions-sidebar.png" alt="Sessions Sidebar with Multi-Agent Filters" width="250"><br>
      <sub><b>Sessions Sidebar</b> · Live Status &amp; Agent Filters</sub>
    </td>
  </tr>
</table>

---

### 2. Live Terminal, Key Deck & Multi-Harness Support (incl. OpenCode & Hermes)

Every agent runs inside a real PTY streamed over a local WebSocket into `xterm.js` with smart dual-scroll handling. Tap the D-Pad toggle to expand the **Key Deck** (`Tab`, `⇧Tab`, `/`, `^O`, `^R`, `Rewind`, `Pg↑`, `Pg↓`). Whenever an agent pauses for confirmation, Agent Deck automatically detects the prompt and raises an amber **`SELECT · ↑ ↓ ↵ OK Esc`** bar right under your thumb.

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/04-terminal-dock.png" alt="Claude Code Live Terminal with Key Deck" width="250"><br>
      <sub><b>Claude Code + Key Deck</b> · D-Pad &amp; Artifact Tray</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/05-opencode-terminal.png" alt="OpenCode Harness Running Natively" width="250"><br>
      <sub><b>OpenCode Harness</b> · Native ARM64 glibc TUI</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/06-hermes-terminal.png" alt="Hermes Agent TUI with Approval Quick Bar" width="250"><br>
      <sub><b>Hermes Agent</b> · Auto Approval Quick-Bar</sub>
    </td>
  </tr>
</table>

---

### 3. Structured Chat, Project Files, Git Diff Review & Local Live Preview

Switch tabs inside any session without interrupting the running agent:

- **Chat v2** renders real-time structured Markdown, copyable code blocks, interactive approval/question/plan cards, live Antigravity Voice sessions with transcripts, inline image lightbox & annotations, collapsible **Reasoning & Tool Call** steps, search, and export — staying tightly synchronized with the live Terminal.
- **Live Browser (`deck-browser`)** embeds an on-device controllable Chromium/WebView browser tab with element snapshots, screenshots into Chat, manual handoff for login/2FA/CAPTCHA, and an instant **STOP** button.
- **Files** lets you browse project folders, inspect or edit source files with conflict checks, preview images/PDFs/artifacts, and upload attachments directly into the agent prompt.
- **Changes** shows `git status` and a color-coded unified diff — **tap any diff line** to send an inline review comment straight back to the active agent.
- **Preview** proxies any local `127.0.0.1` dev server (Vite, Next.js, Flask, etc.) into an isolated preview view with full HMR & WebSocket support.

<table>
  <tr>
    <td align="center" width="25%">
      <img src="docs/screenshots/07-chat-view.png" alt="Structured Chat View" width="200"><br>
      <sub><b>Chat View</b> · Markdown &amp; Tool Steps</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/08-files-explorer.png" alt="Files and Artifacts Explorer" width="200"><br>
      <sub><b>Files &amp; Artifacts</b> · Editor &amp; Previews</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/09-git-changes.png" alt="Git Diff and Tap-to-Review" width="200"><br>
      <sub><b>Git Changes</b> · Tap-a-Line Code Review</sub>
    </td>
    <td align="center" width="25%">
      <img src="docs/screenshots/10-live-preview.png" alt="Local Live Preview" width="200"><br>
      <sub><b>Live Preview</b> · Local Dev Server + HMR</sub>
    </td>
  </tr>
</table>

---

### 4. Settings: 10 Languages, BYOK Voice Dictation & Local API Key Vault

Everything you need to customize Agent Deck is right inside the Settings sheet — no editing dotfiles required:

- **App Language**: Instant live switching across **Auto (System)** + **10 languages** (including **Russian / Русский**) covering the Web UI, server notifications, Android native UI, lock-screen status, and Home Screen Widget.
- **Voice Dictation (STT) & Antigravity Live Voice**: Dictate continuously across natural pauses directly into any terminal or chat using **Android on-device speech recognition** (free, zero API key) or your own **OpenRouter (`microsoft/mai-transcribe-2.5`)**, **Groq Whisper**, **OpenAI Whisper**, or **Custom OpenAI-compatible / self-hosted Whisper** endpoint, plus full interactive **Live Voice** controls inside Chat for Antigravity.
- **Optional Agent API Keys**: Prefer API keys over OAuth? Store them safely in the local vault (`~/.agent-deck/secrets.json`, `0600`) — keys are masked in the UI and injected strictly into the matching agent's session only.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/11-settings-i18n-stt.png" alt="Settings Language and Voice Dictation" width="275"><br>
      <sub><b>Language &amp; Voice Dictation (STT)</b> · 9 Languages &amp; BYOK Providers</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/12-settings-apikeys.png" alt="Optional Local Agent API Keys and Notifications" width="275"><br>
      <sub><b>Scoped API Key Vault &amp; Alerts</b> · Local 0600 Storage &amp; Lock-Screen Status</sub>
    </td>
  </tr>
</table>

---

## Supported Agents & Harnesses

Agent Deck includes a built-in installer (`deck-agents`) and self-healer (`deck-heal`) that handle ARM64 `glibc` compatibility, safe `LD_PRELOAD`, DNS resolution, and update rollbacks automatically:

| # | Agent / Harness | Alias | Install Command | Auth / BYOK Support | Highlights |
| :-: | :--- | :-: | :--- | :--- | :--- |
| `01` | **Antigravity** (Google) | `ag` | `deck-agents install antigravity` | OAuth (`~/.gemini`) or `GEMINI_API_KEY` | Live 5h/7d quotas, artifacts, guarded auto-updates |
| `02` | **Claude Code** (Anthropic) | `cc` | `deck-agents install claude` | OAuth or `ANTHROPIC_API_KEY` | Direct ARM64 glibc runner, structured Chat steps, quotas |
| `03` | **Codex** (OpenAI) | `cx` | `deck-agents install codex` | OAuth or `OPENAI_API_KEY` | Native package, reasoning effort & sandbox modes, quotas |
| `04` | **Grok** (xAI) | `gk` | `deck-agents install grok` | OAuth or `XAI_API_KEY` | Built-in DNS bridge, guarded updates, live quotas |
| `05` | **OpenCode** | `oc` | `deck-agents install opencode` | `/connect` or any BYOK key | Native ARM64 glibc harness, multi-provider (`--auto`, `-m`) |
| `06` | **Hermes Agent** (Nous Research) | `hm` | `deck-agents install hermes` | `/setup` or any BYOK key | Official signed Termux repo, TUI mode (`--tui --yolo`), skills & memory |
| `07` | **Terminal** (Linux Bash) | `sh` | Built-in | — | Full ARM64 Linux shell (`pkg`, `git`, `node`, `python3`, `clang`, `make`) |

> Install everything in one command inside the built-in Terminal:
> ```bash
> deck-agents install all
> ```
> Check installed versions or run an automatic health check at any time:
> ```bash
> deck-agents status
> deck-heal
> ```

---

## How It Works (Architecture)

Agent Deck is engineered as a clean, layered local system with zero external servers required:

```mermaid
flowchart LR
  subgraph Android["Android App (app.agdeck)"]
    UI["WebView UI<br/>(xterm.js · Chat · Files · Diff · i18n)"]
    Native["Native Bridge<br/>(Voice STT · WakeLock · Notifications)"]
    Widget["Home Screen Widget<br/>& Lock-Screen Service"]
  end

  subgraph Engine["Local Loopback Server (127.0.0.1 · Bearer Auth)"]
    API["Node.js HTTP + WebSocket<br/>(server.mjs · settings.mjs · core.mjs)"]
    Vault["Local Secrets Vault<br/>~/.agent-deck/secrets.json (0600)"]
  end

  subgraph Linux["Isolated ARM64 Linux Prefix ($PREFIX)"]
    TMUX["tmux Socket (-L agentendeck)<br/>Persistent Background Sessions"]
    Agents["Antigravity · Claude · Codex<br/>Grok · OpenCode · Hermes · Bash"]
    Heal["Self-Healer (deck-heal)<br/>Safe LD_PRELOAD & glibc-direct"]
  end

  UI <-->|"HTTP + WS (Loopback)"| API
  Native <-->|"WAV / Local STT"| API
  Widget <-->|"GET /api/overview"| API
  API --- Vault
  API <-->|"PTY Bridge"| TMUX
  TMUX --- Agents
  Heal -.->|"Verifies & Repairs"| Agents
```

---

## Quick Start in 3 Minutes

<a id="install-apk"></a>

1. **Download & install the ready-made APK** — grab the latest signed **`AgentDeck-3.5.1.apk`** directly from [GitHub Releases](https://github.com/Tends2o/agent-deck-android/releases/latest) (no build tools needed; if you prefer to compile it yourself, see [Building From Source](#building-from-source) below).
   - Requirements: **Android 8.0+ (ARM64 / aarch64)**; allow *Install unknown apps* for your browser or file manager if prompted.
   - You can verify the APK checksum against `SHA256SUMS.txt` on the release page.
2. **Launch Agent Deck** — on first open, the app automatically unpacks its isolated Linux environment (`node`, `python3`, `git`, `tmux`, `clang`, `pkg`) and starts the local background service.
3. **Install your coding agents** — tap the **Terminal** tile and run:
   ```bash
   deck-agents install claude opencode hermes
   # or install all 6 agents at once:
   deck-agents install all
   ```
4. **Sign in or add your keys**:
   - Either sign in interactively via each agent's native OAuth flow (e.g. `claude`, `agy`, `/connect` in OpenCode, `/setup` in Hermes), **or**
   - Open **⚙ Settings → Optional Agent API Keys** and paste your own provider keys.
5. **Configure Language & Voice Dictation** — in **⚙ Settings**, pick your preferred language (10 languages + Auto) and choose **Android Local** or a cloud STT engine (**OpenRouter MAI-Transcribe 2.5**, **Groq**, **OpenAI**, or **Custom**).

### Recommended Android Device Settings

To prevent Android from aggressively terminating long-running agent processes in the background:

- **Battery**: *Settings → Apps → Agent Deck → Battery → **Unrestricted***
- **Android 12+ Phantom Process Killer**: *Developer Options → **Disable child process restrictions***

---

## Multi-Language Support

Switch languages anytime in **⚙ Settings → Appearance & Language** (no restart required):

| Code | Language | Web UI | Server Alerts & Errors | Android Native, Notifications & Widget | Dictation |
| :---: | :--- | :---: | :---: | :---: | :---: |
| `auto` | System Default | ✅ | ✅ | ✅ | ✅ |
| `en` | English | ✅ | ✅ | ✅ | ✅ |
| `de` | Deutsch (German) | ✅ | ✅ | ✅ | ✅ |
| `es` | Español (Spanish) | ✅ | ✅ | ✅ | ✅ |
| `fr` | Français (French) | ✅ | ✅ | ✅ | ✅ |
| `it` | Italiano (Italian) | ✅ | ✅ | ✅ | ✅ |
| `pt` | Português (Portuguese) | ✅ | ✅ | ✅ | ✅ |
| `tr` | Türkçe (Turkish) | ✅ | ✅ | ✅ | ✅ |
| `ja` | 日本語 (Japanese) | ✅ | ✅ | ✅ | ✅ |
| `zh` | 中文 (Chinese) | ✅ | ✅ | ✅ | ✅ |
| `ru` | Русский (Russian) | ✅ | ✅ | ✅ | ✅ |

Voice dictation additionally supports **19 language codes** (including `nl`, `pl`, `ru`, `ko`, `ar`, `hi`, `uk`, `sv`, `cs`, and `auto`).

---

## Security & Privacy Model

Agent Deck was hardened specifically for open-source distribution and safe day-to-day use:

| Layer | Protection |
| :--- | :--- |
| **Network Binding** | Server binds exclusively to `127.0.0.1` (loopback only — never exposed on Wi-Fi/LAN). |
| **API Authentication** | Per-installation random 48-hex-char Bearer token stored in `~/.agent-deck/local-token` (`0600`), verified with `crypto.timingSafeEqual`. |
| **Secrets Isolation** | All user STT & agent keys live in `~/.agent-deck/secrets.json` (`0600`, atomic writes). Public `GET /api/settings` returns only masked hints (e.g. `gsk_…7f2a`). |
| **Scoped Key Injection** | Each session receives *only* the API keys relevant to that agent via a `0600` temp env file that immediately unlinks itself (`rm -f`) before `exec`, so keys never appear in `ps` / `/proc/cmdline`. |
| **File Browser Sandbox** | `safePath()` blocks `.ssh`, `.aws`, `.gnupg`, `.env*`, `*.pem`, `*.key`, `*.jks`, and all `.agent-deck/{local-token,secrets.json,settings.json,env-*}` files. |
| **SSRF Protection** | Custom STT endpoints must use `https://` or loopback `http://127.0.0.1` / `localhost` with no embedded credentials. |
| **Zero Bundled Secrets** | `DEV_BUILD=false` and empty `DECK_TOKEN` by default; `signing/`, `*.jks`, and `out/` are strictly `.gitignore`d. |

---

## Building From Source

### Prerequisites

- **JDK 17+** (`javac`, `keytool`)
- **Android SDK** (`aapt2`, `d8`, `zipalign`, `apksigner`, `android.jar`)
- **Node.js 20+** and **Python 3**
- **ARM64 bootstrap archive**: Place `bootstrap-aarch64.tar.gz` in `bootstrap/` (built from Termux bootstrap packages — `tools/build.sh` automatically rewrites internal package paths to match `APP_ID` in `build.conf`).

### Build & Sign Your APK

```bash
# 1. Install Node.js server dependencies
(cd deck && npm install)

# 2. Generate your own local signing keystore (ignored by git)
bash tools/new-keystore.sh

# 3. Optional: inspect or customize build.conf (APP_ID, VERSION_NAME, ports)
cat build.conf

# 4. Build, package, align, and sign the APK
bash tools/build.sh
# → Output: out/AgentDeck-3.5.1.apk
```

### Run Automated Tests

```bash
cd deck
npm test
```

The test suite verifies full translation & placeholder parity across all 10 languages (Web UI, Node server, and Android `DeckStrings.java`), `0600` secret persistence & masking, SSRF endpoint validation, scoped per-agent env injection, `safePath()` secret blocking, and CLI argument generation for all agents including **OpenCode** and **Hermes**.

---

## Project Structure

```text
├── android/            # Native Android app (WebView, Foreground Service, Voice STT, Widget, 9 locales)
├── deck/
│   ├── app/src/main/assets/   # Web UI (HTML, CSS, app.js, i18n.js, deck-term.js, SVG icons, xterm.js)
│   ├── server/                # Local Node.js + WebSocket server, tmux PTY bridge, settings & i18n
│   └── tests/                 # Automated unit tests (node:test)
├── robust/             # Self-healing Linux runtime scripts (deck-heal, deck-agents, glibc-direct)
├── tools/              # Standalone APK build & keystore tooling (build.sh, new-keystore.sh)
├── docs/screenshots/   # Real app UI screenshots across all views
├── build.conf          # Release build configuration
├── LIESMICH.md         # German documentation (Deutsche Dokumentation)
└── LICENSE             # MIT License
```

---

## Documentation in German

Eine vollständige deutschsprachige Dokumentation findest du in [LIESMICH.md](LIESMICH.md).

## License

Released under the [MIT License](LICENSE).

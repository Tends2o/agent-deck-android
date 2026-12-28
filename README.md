<div align="center">

# Agent Deck

**Your pocket Linux workstation for AI coding agents — running 100% locally on Android.**

Run **Antigravity**, **Claude Code**, **Codex**, **Grok**, **OpenCode**, **Hermes Agent**, and a full **Bash terminal** side-by-side inside a self-contained ARM64 Linux + tmux environment right on your phone — with live terminal streaming, real-time Chat v2 with interactive approvals & Antigravity Live Voice, an integrated live Browser tab (`deck-browser`), continuous voice dictation, Git diff review, lock-screen status, and 10 languages.

[![Download APK](https://img.shields.io/badge/Download-APK%20v4.1.0-10B981?style=for-the-badge&logo=android&logoColor=white)](https://github.com/Tends2o/agent-deck-android/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Android%208.0%2B%20(ARM64)-14B8A6?style=for-the-badge&logo=android&logoColor=white)](#install-apk)
[![Agents](https://img.shields.io/badge/AI%20Agents-6%20Harnesses%20%2B%20Local%20Models-3B82F6?style=for-the-badge)](#supported-agents--harnesses)
[![Languages](https://img.shields.io/badge/Languages-10%20%2B%20Auto-FB923C?style=for-the-badge)](#multi-language-support)
[![Privacy](https://img.shields.io/badge/Privacy-100%25%20Local%20%26%20BYOK-A78BFA?style=for-the-badge)](#security--privacy-model)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

<p>
  <a href="https://github.com/Tends2o/agent-deck-android/releases/latest/download/AgentDeck-4.1.0.apk"><b>⬇ Download AgentDeck-4.1.0.apk (ARM64)</b></a>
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

## New in 4.1

- **Local models.** Small AI models that run on the phone itself: chat, dictation, speech and search, all offline after the download. One tap sets up a chat model, a recogniser and a voice (1.7 GB together). A picked list shows what fits this phone's memory, and anything else on Hugging Face can be searched and installed.
- **Two engines for everything, and room for more.** `llama.cpp` runs every GGUF model, `sherpa-onnx` runs the speech models. Neither is built into the app: a small JSON recipe says where an engine comes from and how it starts. A new version is downloaded, checked and tried with *your* models first; it takes over only if all of them still work, and the previous one stays for going back. A GitHub project is enough to draft a recipe for another engine.
- **Dictation without internet.** Choose "On this phone" and the text appears while you speak, in any terminal or chat. Claude Code stays the default.
- **Talk with your phone.** A spoken conversation that never leaves the device: listen, think, speak, with a tap to interrupt.
- **A built-in agent.** `Local` reads, searches and edits files and runs commands with a local model. It asks before every change.
- **For your own programs.** `http://127.0.0.1:8805/local/v1` speaks the OpenAI and Anthropic protocols, protected by its own key. `deck-models` does everything from any terminal, also for the other agents.

## New in 4.0

- **Claude Code dictation everywhere.** The recogniser behind Claude Code's `/voice` now works in the terminal, in the chat and in every other agent. Words appear while you speak. Nothing is ever sent by itself. It needs a signed-in Claude Code; Android's own speech engine is no longer used.
- **Second brain.** Every session, file and note has one permanent place on a map. Tilt it and time becomes depth. Search it, open or continue anything, take entries along into a new session, write notes every agent can read (`deck-brain search|show|note` in any terminal). The index is built on the phone and stays there; `.env` files, keys and tokens are left out.
- **Everything follows your finger.** Views, session list, session switching, sheets and the terminal drawer can be caught and reversed mid-flight. Speed, depth and haptics are adjustable, and "Calm" switches motion off.
- **Claude Code, first class.** Permission requests, questions and plans arrive as cards through a small local plugin and can be answered from the notification. Context usage, permission mode, goals, project setup and "clarify first" are one tap away. Nothing is approved automatically.
- **Faster and quieter.** One request paints the first screen, the last session opens without a detour via Home, and idle screens draw nothing.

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

### 4. Local Models — Offline Chat, Dictation & Voice

Small models run directly on the phone. The starter set needs one tap, every suggestion shows its size, and an engine update takes over only after your installed models have passed a test run with it.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/13-local-models.png" alt="Local models with the starter set and suggestions" width="275"><br>
      <sub><b>Local Models</b> · Starter Set &amp; Suggestions for Your Phone</sub>
    </td>
    <td width="50%">
      <b>From any terminal</b>
      <pre>deck-models catalog
deck-models install lfm3-1.7b
deck-models ask "Name three rivers"
deck-models listen note.wav
deck-models engine update</pre>
    </td>
  </tr>
</table>

---

### 5. Settings: 10 Languages, BYOK Voice Dictation & Local API Key Vault

Everything you need to customize Agent Deck is right inside the Settings sheet — no editing dotfiles required:

- **App Language**: Instant live switching across **Auto (System)** + **10 languages** (including **Russian / Русский**) covering the Web UI, server notifications, Android native UI, lock-screen status, and Home Screen Widget.
- **Voice Dictation (STT) & Antigravity Live Voice**: Dictate continuously across natural pauses directly into any terminal or chat with **Claude Code's own dictation** (part of your Claude plan) or your own **OpenRouter (`microsoft/mai-transcribe-2.5`)**, **Groq Whisper**, **OpenAI Whisper**, or **Custom OpenAI-compatible / self-hosted Whisper** endpoint, plus full interactive **Live Voice** controls inside Chat for Antigravity.
- **Optional Agent API Keys**: Prefer API keys over OAuth? Store them safely in the local vault (`~/.agent-deck/secrets.json`, `0600`) — keys are masked in the UI and injected strictly into the matching agent's session only.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/11-settings-i18n-stt.png" alt="Settings Language and Voice Dictation" width="275"><br>
      <sub><b>Language &amp; Voice Dictation (STT)</b> · 10 Languages &amp; BYOK Providers</sub>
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
| `07` | **Local** (built in) | `lo` | *Local models* in the app, or `deck-models install lfm3-1.7b` | none, works offline | Small on-device models, asks before every change |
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
    Native["Native Bridge<br/>(Microphone · WakeLock · Notifications)"]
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

1. **Download & install the ready-made APK** — grab the latest signed **`AgentDeck-4.1.0.apk`** directly from [GitHub Releases](https://github.com/Tends2o/agent-deck-android/releases/latest) (no build tools needed; if you prefer to compile it yourself, see [Building From Source](#building-from-source) below).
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
5. **Configure Language & Voice Dictation** — in **⚙ Settings**, pick your preferred language (10 languages + Auto) and keep **Claude Code** for dictation or choose a cloud STT engine (**OpenRouter MAI-Transcribe 2.5**, **Groq**, **OpenAI**, or **Custom**).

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
# → Output: out/AgentDeck-4.1.0.apk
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
│   │                          # brain/ = second brain, motion.js + nav.js = gestures, voice.js = dictation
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

### Third-party components

The APK bundles [GeckoView](https://mozilla.github.io/geckoview/) by Mozilla for the built-in browser view, unmodified and under the [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/); its source is at [mozilla-firefox/firefox](https://github.com/mozilla-firefox/firefox). Local engines (llama.cpp, sherpa-onnx) and models are not part of the APK. They are downloaded from their publishers when you choose them and keep their own licenses, which the app shows for each one.

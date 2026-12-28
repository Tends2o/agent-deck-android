# Agent Deck (Deutsch)

**Deine lokale Linux-Workstation für KI-Coding-Agenten — direkt auf Android.**

Starte **Antigravity**, **Claude Code**, **Codex**, **Grok**, **OpenCode**, **Hermes Agent** und ein vollwertiges **Linux-Terminal (Bash)** parallel in einer eigenen, selbstheilenden ARM64-Linux-/tmux-Umgebung auf deinem Smartphone — ohne SSH-Server, ohne Cloud-Zwang und ohne fest einprogrammierte API-Keys.

> **⬇ Fertige APK direkt installieren:** [**AgentDeck-4.1.0.apk (ARM64) herunterladen**](https://github.com/Tends2o/agent-deck-android/releases/latest/download/AgentDeck-4.1.0.apk) · [Alle Releases & SHA-256](https://github.com/Tends2o/agent-deck-android/releases/latest)
>
> Für die ausführliche englische Startseite mit allen 13 Screenshots siehe [README.md](README.md).

<div align="center">
<table>
  <tr>
    <td align="center" width="33%"><img src="docs/screenshots/01-home-dark.png" alt="Startseite Dark" width="230"><br><sub><b>Startseite</b> · 7 Kacheln &amp; Quotas</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/04-terminal-dock.png" alt="Terminal und Key-Deck" width="230"><br><sub><b>Live-Terminal</b> · D-Pad &amp; Key-Deck</sub></td>
    <td align="center" width="33%"><img src="docs/screenshots/11-settings-i18n-stt.png" alt="Einstellungen Sprache und Diktat" width="230"><br><sub><b>Einstellungen</b> · 10 Sprachen &amp; Diktat</sub></td>
  </tr>
</table>
</div>

---

## Neu in 4.1

- **Lokale Modelle.** Kleine KI-Modelle, die auf dem Handy selbst laufen: Chat, Diktat, Stimme und Suche, nach dem Laden ganz ohne Internet. Ein Tipp richtet Chat-Modell, Erkennung und Stimme ein (zusammen 1,7 GB). Eine Vorauswahl zeigt, was in den Speicher dieses Handys passt; alles andere auf Hugging Face lässt sich suchen und installieren.
- **Zwei Engines für alles, weitere jederzeit.** `llama.cpp` führt jedes GGUF-Modell aus, `sherpa-onnx` die Sprachmodelle. Keine davon steckt fest in der App: Ein kleines JSON-Rezept sagt, woher eine Engine kommt und wie sie startet. Eine neue Fassung wird geladen, geprüft und zuerst mit *deinen* Modellen ausprobiert. Sie übernimmt nur, wenn alle weiter laufen, und die vorherige bleibt zum Zurückgehen liegen. Für eine weitere Engine genügt ein GitHub-Projekt, daraus entsteht der Entwurf des Rezepts.
- **Diktat ohne Internet.** Mit „Auf diesem Handy“ erscheint der Text schon beim Sprechen, in jedem Terminal und Chat. Voreingestellt bleibt Claude Code.
- **Mit dem Handy sprechen.** Ein Gespräch, das das Gerät nie verlässt: zuhören, nachdenken, antworten, mit einem Tipp zum Unterbrechen.
- **Ein eingebauter Agent.** `Local` liest, sucht und ändert Dateien und führt Befehle aus, mit einem lokalen Modell. Vor jeder Änderung fragt er.
- **Für eigene Programme.** `http://127.0.0.1:8805/local/v1` versteht die Protokolle von OpenAI und Anthropic und hat einen eigenen Schlüssel. `deck-models` kann alles auch im Terminal, ebenso für die anderen Agenten.

## Neu in 4.0

- **Claude-Code-Diktat überall.** Die Erkennung hinter `/voice` arbeitet jetzt im Terminal, im Chat und bei jedem anderen Agenten. Die Wörter erscheinen beim Sprechen, abgeschickt wird nie von selbst. Nötig ist ein angemeldetes Claude Code; die Spracherkennung von Android wird nicht mehr benutzt.
- **Zweites Gehirn.** Jede Sitzung, Datei und Notiz hat einen festen Platz auf einer Karte. Gekippt wird Zeit zu Tiefe. Suchen, öffnen, fortsetzen, Einträge in eine neue Sitzung mitnehmen und Notizen schreiben, die jeder Agent lesen kann (`deck-brain search|show|note` in jedem Terminal). Das Verzeichnis entsteht auf dem Telefon und bleibt dort; `.env`-Dateien, Schlüssel und Tokens werden ausgelassen.
- **Alles folgt dem Finger.** Ansichten, Sitzungsliste, Sitzungswechsel, Blätter und Terminal-Fenster lassen sich mitten in der Bewegung greifen und umkehren. Tempo, Tiefe und Vibration sind einstellbar, „Ruhig“ schaltet Bewegung ab.
- **Claude Code ganz eingebunden.** Freigaben, Fragen und Pläne kommen über eine kleine lokale Erweiterung als Karten und lassen sich aus der Benachrichtigung beantworten. Kontextverbrauch, Freigabemodus, Ziele, Projekt-Einrichtung und „Erst klären“ sind einen Tipp entfernt. Nichts wird von selbst freigegeben.
- **Schneller und ruhiger.** Eine Anfrage füllt den ersten Bildschirm, die letzte Sitzung öffnet ohne Umweg, ruhende Bildschirme zeichnen nichts.

---

## Highlights

- **6 KI-Coding-Agenten + Bash lokal auf Android**:
  - **Antigravity (`ag`)**, **Claude Code (`cc`)**, **Codex (`cx`)**, **Grok (`gk`)**, **OpenCode (`oc`)**, **Hermes Agent (`hm`)** und **Terminal (`sh`)**
  - Einfache Installation über `deck-agents install <name>` oder `deck-agents install all`
  - Automatische Selbstheilung (`deck-heal`) für `glibc`, sicheres `LD_PRELOAD` und Update-Schutz
- **Komplette Arbeitsumgebung für unterwegs**:
  - **Live-Terminal (`xterm.js` + `tmux`)** mit D-Pad, Key-Deck, Fokusmodus und automatischer Bestätigungsleiste (`SELECT · ↑ ↓ ↵ OK Esc`)
  - **Chat v2 (Echtzeit)** mit Markdown, Codeblöcken, interaktiven Freigabe-/Frage-/Plan-Karten, Antigravity-Live-Sprache inkl. Transkript & Steuerkarte, Bild-Annotationen, einklappbaren Denk-/Tool-Schritten, Suche, Export und synchronem Terminal-Drawer
  - **Integrierter Live-Browser (`deck-browser`)** mit Live-Ansicht, Screenshots direkt in den Chat, manueller Übergabe für Login/2FA/CAPTCHA und jederzeit nutzbarem **STOPP**-Button
  - **Dateibrowser & Artefakte** mit Editor, Vorschau für Bilder/PDFs und Upload in den Prompt
  - **Git-Änderungen** mit farbigem Diff — jede Zeile antippbar für direkte Review-Kommentare an den Agenten
  - **Lokale Live-Vorschau** für Dev-Server auf `127.0.0.1` inkl. HMR & WebSockets
- **10 Sprachen + Auto**: Englisch, Deutsch, Spanisch, Französisch, Italienisch, Portugiesisch, Türkisch, Japanisch, Chinesisch und **Russisch (Русский)** (Web-UI, Server-Meldungen, Android-Benachrichtigungen & Widget).
- **Spracheingabe & BYOK-API-Keys**:
  - Kontinuierliches Diktieren über natürliche Sprechpausen mit dem **Diktat von Claude Code** (im Claude-Abo enthalten) oder eigenem Key für **OpenRouter (`microsoft/mai-transcribe-2.5`)**, **Groq Whisper**, **OpenAI** oder **Custom/Self-Hosted Whisper** sowie interaktive **Live-Sprache** direkt im Chat (Antigravity)
  - Optionale Agenten-API-Keys werden ausschließlich lokal in `~/.agent-deck/secrets.json` (`0600`) gespeichert und nur an den jeweils passenden Agenten übergeben.
- **Sperrbildschirm-Status, Pop-ups & Homescreen-Widget**: Behalte laufende Sitzungen und Rückfragen im Blick, auch wenn die App im Hintergrund läuft.

---

## Schnellstart

1. **Fertige APK herunterladen & installieren** — lade die signierte **`AgentDeck-4.1.0.apk`** direkt aus den [GitHub Releases](https://github.com/Tends2o/agent-deck-android/releases/latest) herunter und installiere sie auf deinem Android-Gerät (Android 8.0+, ARM64; ggf. *Unbekannte Apps installieren* erlauben). Alternativ kannst du die APK auch [selbst bauen](#selbst-bauen--testen).
2. **App öffnen** — beim ersten Start entpackt Agent Deck automatisch seine eigene Linux-Umgebung und startet den lokalen Hintergrunddienst.
3. **Agenten installieren** — im integrierten Terminal:
   ```bash
   deck-agents install claude opencode hermes
   # oder alle auf einmal:
   deck-agents install all
   ```
4. **Sprache & Diktat einstellen** — über das Zahnrad (**⚙ Einstellungen**) oben rechts.

### Empfohlene Android-Einstellungen

Damit Android laufende Agenten im Hintergrund nicht beendet:
- **Akku**: *Einstellungen → Apps → Agent Deck → Akku → **Uneingeschränkt***
- **Android 12+**: *Entwickleroptionen → **Beschränkungen für untergeordnete Prozesse deaktivieren*** (*Disable child process restrictions*)

---

## Selbst bauen & testen

Voraussetzungen: JDK 17+, Android SDK (`aapt2`, `d8`, `zipalign`, `apksigner`, `android.jar`), Node.js 20+, Python 3 sowie ein ARM64-Bootstrap-Archiv unter `bootstrap/`.

```bash
# Node.js-Abhängigkeiten installieren
(cd deck && npm install)

# Eigenen Signier-Schlüssel erzeugen (bleibt lokal, steht in .gitignore)
bash tools/new-keystore.sh

# APK bauen und signieren
bash tools/build.sh
# Ausgabe: out/AgentDeck-4.1.0.apk

# Automatisierte Tests ausführen
cd deck && npm test
```

## Sicherheit & Datenschutz

- Server lauscht ausschließlich auf `127.0.0.1` (Loopback) mit zufälligem Token (`~/.agent-deck/local-token`, `0600`).
- Keine API-Keys, Passwörter oder Keystores im Repository.
- Alle persönlichen Schlüssel liegen nur lokal auf dem Gerät (`secrets.json`, `0600`) und sind im Dateibrowser blockiert.

## Lizenz

[MIT-Lizenz](LICENSE)

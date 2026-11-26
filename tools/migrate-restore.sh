#!/data/data/app.agdeck/files/usr/bin/bash
# Umzug, Schritt 3 – in der App ausführen, die die Daten bekommen soll (im Terminal-Agenten):
#
#   bash /sdcard/Documents/AgentDeck-Projekt/tools/migrate-restore.sh
#
# Erkennt selbst, in welcher App es läuft, und nimmt die passende Sicherung aus migrate-backup.sh:
# Download/AgentDeck-Umzug/ (gleiche App) bzw. Download/AgentDeck-Umzug-<app-id>/ (Klon).
# Jeder Schritt meldet sich; alles steht zusätzlich in Download/AgentDeck-Umzug-protokoll.txt.
#
# Testmodus (packt in einen anderen Ordner aus, löscht nichts):
#   AGDECK_RESTORE_TEST_DST=/irgendein/ordner PREFIX=/data/data/<app-id>/files/usr bash migrate-restore.sh
set -uo pipefail
DL=/storage/emulated/0/Download
LOG=$DL/AgentDeck-Umzug-protokoll.txt
say()  { printf '%s\n' "$*"; printf '%s  %s\n' "$(date +%T)" "$*" >> "$LOG" 2>/dev/null; }
fail() { say "FEHLER: $*"; say "Abgebrochen – es wurde nichts verändert, außer es steht oben „Spiele zurück“."; exit 1; }

say "=== Agent-Deck-Umzug: Zurückspielen ==="
[ -n "${PREFIX:-}" ] || fail "PREFIX ist nicht gesetzt – bitte im Terminal von Agent Deck ausführen."
OWN=$(basename "$(dirname "$(dirname "$PREFIX")")")
DST=${AGDECK_RESTORE_TEST_DST:-/data/data/$OWN/files}
say "Diese App: $OWN"

[ -r "$DL" ] || fail "Kein Zugriff auf den internen Speicher. Android-Einstellungen → Apps → $OWN → Berechtigungen → „Zugriff auf alle Dateien“ erlauben."
DIR=$DL/AgentDeck-Umzug-$OWN
[ -d "$DIR" ] || DIR=$DL/AgentDeck-Umzug
SRC=
for f in "$DIR/agentdeck-daten.tar.gz" "$DIR/agentdeck-daten.tar"; do
  [ -f "$f" ] && { SRC=$f; break; }
done
[ -n "$SRC" ] || fail "Keine Sicherung gefunden (gesucht in $DL/AgentDeck-Umzug-$OWN und $DL/AgentDeck-Umzug)."
say "Sicherung: $SRC ($(du -h "$SRC" | cut -f1))"

ZIEL=$(cat "$DIR/ziel-app.txt" 2>/dev/null || echo "$OWN")
[ "$ZIEL" = "$OWN" ] || fail "Diese Sicherung ist für $ZIEL, nicht für $OWN."
if [ -z "${AGDECK_RESTORE_TEST_DST:-}" ]; then
  [ -f "$DST/usr/.agdeck-bootstrap" ] || fail "Die App ist noch nicht eingerichtet – bitte zuerst einmal öffnen und warten."
fi

say "Prüfe die Prüfsumme (1–2 Minuten) …"
(cd "$DIR" && sha256sum -c --quiet "${SRC##*/}.sha256") || fail "Prüfsumme stimmt nicht – Sicherung beschädigt."
say "Prüfsumme ok."

say "Spiele zurück nach $DST (einige Minuten, Fortschritt alle ~100 MB) …"
mkdir -p "$DST"
tar -C "$DST" -xpf "$SRC" --checkpoint=10000 --checkpoint-action=echo='  … %T' 2>&1 | tee -a "$LOG"
rc=${PIPESTATUS[0]}
[ "$rc" -eq 0 ] || fail "Auspacken fehlgeschlagen (tar Exit $rc) – Details oben."
say "Zurückgespielt."

if [ -n "${AGDECK_RESTORE_TEST_DST:-}" ]; then
  say "Testmodus: Sicherung bleibt liegen."
elif [ "$DIR" != "$DL/AgentDeck-Umzug" ]; then
  rm -rf "$DIR" && say "Sicherung gelöscht (enthielt deine Agenten-Logins)."
else
  say "Die Sicherung $DIR enthält deine Agenten-Logins – löschen, sobald alles läuft."
fi
say "FERTIG. Jetzt:"
say "  1. App ganz beenden (Android-Einstellungen → Apps → $OWN → Beenden erzwingen) und neu öffnen"
say "  2. Berechtigungen ggf. neu erteilen (Mikrofon, Benachrichtigungen, Dateizugriff, Akku „Uneingeschränkt“)"
say "  3. Im Terminal: deck-heal   (prüft alles und zeigt einen Bericht)"

#!/data/data/app.agdeck/files/usr/bin/bash
# Umzug, Schritt 1 – in der App ausführen, deren Daten gesichert werden sollen:
#
#   bash /storage/emulated/0/Documents/AgentDeck-Projekt/tools/migrate-backup.sh
#       → Download/AgentDeck-Umzug/agentdeck-daten.tar.gz           (für dieselbe App nach Neuinstallation)
#   bash …/migrate-backup.sh app.agdtst
#       → Download/AgentDeck-Umzug-app.agdtst/agentdeck-daten.tar    (Klon für eine andere App, z. B. die
#                                                                      Testversion; alle Pfade umgeschrieben)
#
# Sichert Home (Agenten-Logins, Projekte, Einstellungen, Selbstheilung) und die Linux-Umgebung samt
# installierter Pakete. Caches und Temporäres bleiben weg.
# Achtung: Die Sicherung enthält deine Agenten-Logins – nach dem Zurückspielen löschen.
set -euo pipefail
PRJ=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OWN=$(basename "$(dirname "$(dirname "${PREFIX:?PREFIX fehlt}")")")      # eigene App-ID, z. B. app.agdeck
TARGET=${1:-$OWN}
SRC=/data/data/$OWN/files
DL=/storage/emulated/0/Download
fail() { echo "Fehler: $*" >&2; exit 1; }
[ ${#TARGET} -eq ${#OWN} ] || fail "Ziel-ID muss ${#OWN} Zeichen haben wie $OWN"
EXCLUDES=(--exclude=usr/tmp --exclude=usr/var/run --exclude=home/.cache
          --exclude=usr/var/lib/agdeck/guard --exclude=home/agentdeck-rebuild)

if [ "$TARGET" = "$OWN" ]; then
  DST=$DL/AgentDeck-Umzug; OUT=$DST/agentdeck-daten.tar.gz
else
  DST=$DL/AgentDeck-Umzug-$TARGET; OUT=$DST/agentdeck-daten.tar
fi
mkdir -p "$DST"
rm -f "$DST"/agentdeck-daten.tar* "$DST/inhalt.txt"
echo "Sichere $SRC für $TARGET … (dauert einige Minuten)"
set +e
if [ "$TARGET" = "$OWN" ]; then
  tar -C "$SRC" -czpf "$OUT.part" --warning=no-file-changed --warning=no-file-ignored "${EXCLUDES[@]}" home usr
  st=($? 0)
else
  tar -C "$SRC" -cpf - --warning=no-file-changed --warning=no-file-ignored "${EXCLUDES[@]}" home usr |
    python3 -I "$PRJ/tools/retarget.py" --old "$OWN" --new "$TARGET" - "$OUT.part"
  st=("${PIPESTATUS[@]}")
fi
set -e
[ "${st[0]}" -le 1 ] || fail "tar Exit ${st[0]}"          # 1 = eine Datei änderte sich beim Lesen (normal)
[ "${st[1]}" -eq 0 ] || fail "Umschreiben fehlgeschlagen"
echo "Prüfe die Sicherung …"
tar -tf "$OUT.part" > "$DST/inhalt.txt"
for must in home/.bashrc usr/bin/bash usr/.agdeck-bootstrap; do
  grep -qx "$must" "$DST/inhalt.txt" || fail "Sicherung unvollständig: $must fehlt"
done
mv -f "$OUT.part" "$OUT"
(cd "$DST" && sha256sum "${OUT##*/}" > "${OUT##*/}.sha256")
echo "$TARGET" > "$DST/ziel-app.txt"
echo "Fertig: $OUT ($(du -h "$OUT" | cut -f1), $(wc -l < "$DST/inhalt.txt") Einträge)"

#!/data/data/app.agdeck/files/usr/bin/bash
# Erzeugt den Signaturschlüssel für Agent Deck – nur einmal nötig.
#
# WICHTIG: Ohne genau diesen Schlüssel lassen sich keine Updates über die installierte App spielen
# (Android verlangt für Updates dieselbe Signatur). Deshalb legt das Skript sofort eine zweite Kopie
# in Download/ ab. Bitte zusätzlich außerhalb des Handys sichern (z. B. Google Drive, Passwort-Manager).
set -euo pipefail
PRJ=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
S=$PRJ/signing
KS=agentdeck-release.jks
if [ -e "$S/$KS" ]; then
  echo "Es gibt schon einen Schlüssel ($S/$KS) – wird nicht überschrieben." >&2
  exit 1
fi
mkdir -p "$S"
head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32 > "$S/keystore.pass"
keytool -genkeypair -keystore "$S/$KS" -storetype PKCS12 -alias agentdeck \
  -keyalg RSA -keysize 3072 -validity 36500 \
  -dname "CN=Agent Deck, OU=OpenSource, O=AgentDeck, C=US" \
  -storepass:file "$S/keystore.pass" -keypass:file "$S/keystore.pass" 2>&1 | grep -v '^$' || true
printf 'KS_FILE=%s\nKS_ALIAS=agentdeck\n' "$KS" > "$S/keystore.properties"

BACKUP=/storage/emulated/0/Download/AgentDeck-Signaturschluessel-$(date +%Y-%m-%d).zip
(cd "$PRJ" && zip -q -r "$BACKUP" signing)
echo "Schlüssel angelegt:        $S/$KS"
echo "Zweite Kopie:              $BACKUP"
echo "Fingerabdruck (SHA-256):   $(keytool -list -v -keystore "$S/$KS" -storepass:file "$S/keystore.pass" 2>/dev/null | grep -m1 'SHA256:' | sed 's/.*SHA256: //')"

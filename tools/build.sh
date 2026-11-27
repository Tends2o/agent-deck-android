#!/data/data/app.agdeck/files/usr/bin/bash
# Agent Deck – baut die APK ohne Gradle, direkt auf dem Handy.
#
#   bash tools/build.sh          → out/AgentDeck-<version>.apk          (Einstellungen: build.conf)
#   bash tools/build.sh test     → out/AgentDeck-Test-<version>.apk     (zusätzlich: build-test.conf)
#
# Signiert wird mit signing/ (bash tools/new-keystore.sh); ohne Schlüssel entsteht eine unsignierte APK.
# Braucht: pkg install openjdk-21 aapt aapt2 d8 apksigner zip
# android.jar (Android-SDK-Plattform) wird beim ersten Mal von Google geladen und per Prüfsumme geprüft.
# Gebaut wird in einem privaten Ordner (der interne Speicher kennt keine Ausführungsrechte/Symlinks).
set -euo pipefail
PRJ=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
VARIANT=${1:-}
source "$PRJ/build.conf"
if [ -n "$VARIANT" ]; then
  [ -f "$PRJ/build-$VARIANT.conf" ] || { echo "build-$VARIANT.conf fehlt" >&2; exit 1; }
  source "$PRJ/build-$VARIANT.conf"
fi
SRC_ID=app.agdeck                 # App-ID, für die Quellen und Linux-Umgebung geschrieben sind
JAVA_PKG=de.privat.agentendeck.local
B=${AGDECK_BUILD_DIR:-$HOME/.cache/agentdeck-build}${VARIANT:+-$VARIANT}
SDKDIR=$HOME/.cache/agentdeck-sdk/android-$COMPILE_SDK
JAR=$SDKDIR/android.jar
EPOCH=$(git -C "$PRJ" log -1 --format=%ct 2>/dev/null || echo 1767225600)

step() { printf '\033[1;36m[build%s]\033[0m %s\n' "${VARIANT:+ $VARIANT}" "$*"; }
fail() { printf '\033[1;31m[build] Fehler:\033[0m %s\n' "$*" >&2; exit 1; }
for t in javac aapt2 d8 zipalign apksigner zip tar gzip python3; do
  command -v "$t" >/dev/null || fail "$t fehlt – pkg install openjdk-21 aapt aapt2 d8 apksigner zip"
done
[ ${#APP_ID} -eq ${#SRC_ID} ] || fail "APP_ID muss ${#SRC_ID} Zeichen haben (wie $SRC_ID)"

# --- 0. android.jar ------------------------------------------------------------------------------
if [ ! -f "$JAR" ]; then
  step "Lade Android-SDK-Plattform $COMPILE_SDK von Google …"
  mkdir -p "$SDKDIR"
  python3 -I - "$COMPILE_SDK" "$SDKDIR" <<'PY'
import hashlib, io, re, sys, urllib.request, zipfile
api, out = sys.argv[1], sys.argv[2]
base = 'https://dl.google.com/android/repository/'
xml = urllib.request.urlopen(base + 'repository2-3.xml', timeout=60).read().decode()
found = re.findall(r'<checksum type="sha1">([0-9a-f]{40})</checksum>\s*<url>(platform-%s_r(\d+)\.zip)</url>' % api, xml)
if not found:
    sys.exit(f'Plattform {api} nicht im Google-Katalog gefunden')
sha, name, _ = max(found, key=lambda f: int(f[2]))
data = urllib.request.urlopen(base + name, timeout=600).read()
if hashlib.sha1(data).hexdigest() != sha:
    sys.exit(f'Prüfsumme von {name} stimmt nicht – abgebrochen')
z = zipfile.ZipFile(io.BytesIO(data))
member = next(n for n in z.namelist() if n.endswith('/android.jar'))
open(out + '/android.jar', 'wb').write(z.read(member))
print(f'{name} geprüft (SHA-1 {sha})')
PY
fi

rm -rf "$B"
mkdir -p "$B"/{gen,classes,dex,assets/bootstrap,assets/deck,stage}

# --- 1. Quellen bereitstellen (bei anderer App-ID umgeschrieben) -----------------------------------
step "Quellen bereitstellen ($APP_ID)"
cp -r "$PRJ/android/src/main" "$B/stage/android"
cp -r "$PRJ/deck" "$B/stage/deck"
rm -rf "$B/stage/deck/state" "$B/stage/deck/.version"
if [ -d "$PRJ/robust" ]; then
  cp -r "$PRJ/robust" "$B/stage/deck/robust"
fi
MANIFEST=$B/stage/android/AndroidManifest.xml
sed -i "s/android:label=\"Agent Deck\"/android:label=\"$APP_LABEL\"/g" "$MANIFEST"
if [ "$APP_ID" != "$SRC_ID" ]; then
  sed -i "s/${SRC_ID//./\\.}/$APP_ID/g" "$MANIFEST"
  # Termux-kompatible Klassen leben im Java-Paket <app-id>.app (Termux-Werkzeuge rufen sie so auf)
  mkdir -p "$B/stage/android/java/${APP_ID//.//}"
  mv "$B/stage/android/java/${SRC_ID//.//}/app" "$B/stage/android/java/${APP_ID//.//}/app"
  sed -i "s/^package ${SRC_ID//./\\.}\.app;/package $APP_ID.app;/" "$B"/stage/android/java/${APP_ID//.//}/app/*.java
  find "$B/stage/deck" -type f -print0 | xargs -0 python3 -I "$PRJ/tools/repatch.py" --old "$SRC_ID" --new "$APP_ID" --files 2>/dev/null
fi

# --- 2. Deck-Server-Archiv (wird auf dem Gerät zu $PREFIX/opt/agent-deck) ------------------------
step "Deck-Server-Archiv packen"
find "$B/stage/deck" -type d -exec chmod 700 {} +
find "$B/stage/deck" -type f -exec chmod 600 {} +
chmod 700 "$B"/stage/deck/server/*.py "$B"/stage/deck/server/*.sh
[ -f "$B/stage/deck/robust/deck-heal" ] && chmod 700 "$B/stage/deck/robust/deck-heal"
tar --format=gnu --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$EPOCH" \
    -cf - -C "$B/stage/deck" . | gzip -n -9 > "$B/assets/deck/deck-server.tar.gz"

# --- 3. App-Assets: Web-Oberfläche + Linux-Umgebung ------------------------------------------------
step "Assets zusammenstellen"
cp -r "$B/stage/deck/app/src/main/assets/." "$B/assets/"
BOOT=$PRJ/bootstrap/bootstrap-aarch64.tar.gz
if [ "$APP_ID" != "$SRC_ID" ]; then
  CACHE=$HOME/.cache/agentdeck-bootstrap/$APP_ID-$(sha1sum < "$BOOT" | cut -c1-12).tar.gz
  if [ ! -f "$CACHE" ]; then
    step "Linux-Umgebung auf $APP_ID umschreiben (einmalig, dauert etwas) …"
    mkdir -p "${CACHE%/*}"
    python3 -I "$PRJ/tools/retarget.py" --old "$SRC_ID" --new "$APP_ID" "$BOOT" "$CACHE"
  fi
  BOOT=$CACHE
fi
cp "$BOOT" "$B/assets/bootstrap/bootstrap-aarch64.tar.gz"

# --- 4. Ressourcen + Manifest --------------------------------------------------------------------
step "Ressourcen kompilieren (aapt2)"
aapt2 compile --dir "$B/stage/android/res" -o "$B/res.zip"
aapt2 link -o "$B/base.apk" -I "$JAR" --manifest "$MANIFEST" \
    --min-sdk-version "$MIN_SDK" --target-sdk-version "$TARGET_SDK" \
    --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
    --custom-package "$JAVA_PKG" --java "$B/gen" \
    -A "$B/assets" -0 gz -0 arsc "$B/res.zip"

# --- 5. BuildConfig ------------------------------------------------------------------------------
mkdir -p "$B/gen/${JAVA_PKG//.//}"
cat > "$B/gen/${JAVA_PKG//.//}/BuildConfig.java" <<EOF
package $JAVA_PKG;

/** Erzeugt von tools/build.sh aus build.conf – nicht von Hand ändern. */
public final class BuildConfig {
    public static final String APPLICATION_ID = "$APP_ID";
    public static final boolean DEBUG = false;
    public static final int DECK_PORT = $DECK_PORT;
    public static final int DECK_PREVIEW_PORT = $DECK_PREVIEW_PORT;
    public static final String DECK_TOKEN = "$DECK_TOKEN";
    public static final boolean DEV_BUILD = $DEV_BUILD;
    public static final String SERVER_URL = "http://127.0.0.1:$DECK_PORT";
    public static final int VERSION_CODE = $VERSION_CODE;
    public static final String VERSION_NAME = "$VERSION_NAME";
}
EOF

# --- 6. Java → class → dex -------------------------------------------------------------------------
step "Java kompilieren"
find "$B/stage/android/java" "$B/gen" -name '*.java' > "$B/sources.txt"
javac -encoding UTF-8 -source 17 -target 17 -Xlint:-options -nowarn \
    -classpath "$JAR" -d "$B/classes" @"$B/sources.txt"
step "dex erzeugen (d8)"
find "$B/classes" -name '*.class' > "$B/classes.txt"
d8 --release --min-api "$MIN_SDK" --lib "$JAR" --output "$B/dex" @"$B/classes.txt"

# --- 7. APK fertigstellen ----------------------------------------------------------------------------
step "APK zusammensetzen, ausrichten, signieren"
(cd "$B/dex" && zip -q -X "$B/base.apk" classes.dex)
zipalign -p -f 4 "$B/base.apk" "$B/aligned.apk"
mkdir -p "$PRJ/out"
NAME=AgentDeck${VARIANT:+-${VARIANT^}}-$VERSION_NAME
if [ -f "$PRJ/signing/keystore.properties" ]; then
  source "$PRJ/signing/keystore.properties"     # KS_FILE, KS_ALIAS
  OUT="$PRJ/out/$NAME.apk"
  apksigner sign --ks "$PRJ/signing/$KS_FILE" --ks-key-alias "$KS_ALIAS" \
      --ks-pass "file:$PRJ/signing/keystore.pass" \
      --out "$OUT" "$B/aligned.apk"
  apksigner verify "$OUT"
else
  OUT="$PRJ/out/$NAME-unsigned.apk"
  cp "$B/aligned.apk" "$OUT"
  printf '\033[33m[build] Kein Schlüssel in signing/ – APK ist unsigniert (bash tools/new-keystore.sh)\033[0m\n'
fi
step "fertig: $OUT ($(du -h "$OUT" | cut -f1))"

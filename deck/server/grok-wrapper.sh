#!/data/data/app.agdeck/files/usr/bin/bash
# agdeck-robust: grok-wrapper v1
# Vom App-Server benutzter Grok-Start. Leitet an bin/grok weiter (mit Update-Schutz);
# nur falls es den nicht gibt, das frühere Verhalten.
set -euo pipefail
TERMUX_PREFIX="${PREFIX:-/data/data/app.agdeck/files/usr}"
if [[ -x "$TERMUX_PREFIX/bin/grok" ]]; then
  exec "$TERMUX_PREFIX/bin/grok" "$@"
fi
GROK_BIN="${HOME:-/data/data/app.agdeck/files/home}/.grok/bin/grok"
if [[ -r /etc/resolv.conf ]]; then
  exec "$GROK_BIN" "$@"
elif command -v proot >/dev/null 2>&1 && [[ -r "$TERMUX_PREFIX/etc/resolv.conf" ]]; then
  exec proot --kill-on-exit -b "$TERMUX_PREFIX/etc/resolv.conf:/etc/resolv.conf" "$GROK_BIN" "$@"
else
  exec "$GROK_BIN" "$@"
fi

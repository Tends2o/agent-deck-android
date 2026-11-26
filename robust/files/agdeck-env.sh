# agdeck-robust: agdeck-env v2
# Agent Deck: termux-exec (LD_PRELOAD) für Login-Shells so einstellen, dass auch glibc-Programme
# nicht abstürzen – aber nur, wenn das auf diesem Gerät nachweislich funktioniert
# (Prüfung in libexec/agdeck/preload.sh). Sonst bleibt bzw. wird es der normale termux-exec-Pfad.
if [ -r /data/data/app.agdeck/files/usr/libexec/agdeck/preload.sh ]; then
	. /data/data/app.agdeck/files/usr/libexec/agdeck/preload.sh
	case "${LD_PRELOAD:-}" in
		'' | */libtermux-exec*.so | */agdeck-preload/*)
			_ad_v=$(agdeck_safe_preload)
			[ -n "$_ad_v" ] || _ad_v=$(agdeck_plain_preload)
			[ -n "$_ad_v" ] && export LD_PRELOAD="$_ad_v"
			unset _ad_v
			;;
	esac
fi

# agdeck-robust: preload v1
# Agent Deck – termux-exec über LD_PRELOAD, ohne dass glibc-Programme abstürzen.
# Zum Einbinden mit "." (sh, dash, bash). Stellt bereit:
#
#   agdeck_safe_preload   gibt den sicheren LD_PRELOAD-Wert aus – aber nur, wenn er auf
#                         diesem Gerät nachweislich funktioniert. Sonst: keine Ausgabe.
#   agdeck_plain_preload  gibt den normalen termux-exec-Pfad aus (Rückfall für Android-Programme).
#
# Der sichere Wert ist  $PREFIX/lib/agdeck-preload/$PLATFORM/libtermux-exec.so  ($PLATFORM wörtlich).
# Androids Linker nimmt den Pfad wörtlich → termux-exec. glibc setzt für $PLATFORM "aarch64" ein
# → glibc-libc.so.6, die ohnehin geladen ist, also nichts. Das wird getestet, und zwar neu nach jedem
# Gerätestart und nach jeder Änderung an termux-exec oder glibc (Ergebnis in var/lib/agdeck).
# Schlägt der Test fehl (z. B. weil ein Android-Update den Linker ändert), wird der Wert nicht
# benutzt: Dann gilt automatisch wieder das alte Verhalten.

agdeck_plain_preload() {
	for _ap_c in libtermux-exec-ld-preload.so libtermux-exec.so; do
		if [ -e "/data/data/app.agdeck/files/usr/lib/$_ap_c" ]; then
			printf '%s\n' "/data/data/app.agdeck/files/usr/lib/$_ap_c"
			unset _ap_c
			return 0
		fi
	done
	unset _ap_c
	return 0
}

agdeck_safe_preload() {
	_ap_p=/data/data/app.agdeck/files/usr
	_ap_dir=$_ap_p/lib/agdeck-preload
	_ap_safe="$_ap_dir/\$PLATFORM/libtermux-exec.so"
	_ap_state=$_ap_p/var/lib/agdeck/preload.state
	_ap_te=$(agdeck_plain_preload)
	_ap_glibc=$_ap_p/glibc/lib/libc.so.6
	_ap_out=
	if [ -n "$_ap_te" ]; then
		# Schlüssel: dieser Gerätestart + Identität (Inode, Größe, Zeit) der beiden Bibliotheken
		_ap_boot=
		read -r _ap_boot < /proc/sys/kernel/random/boot_id 2>/dev/null
		_ap_key="$_ap_boot $(stat -L --printf '%i:%s:%Y ' "$_ap_te" "$_ap_glibc" 2>/dev/null)"
		_ap_key=${_ap_key% }
		_ap_old=
		[ -r "$_ap_state" ] && read -r _ap_old < "$_ap_state"
		case $_ap_old in
			"ok $_ap_key") _ap_out=$_ap_safe ;;
			"fail $_ap_key") ;;
			*)
				# Verweise (neu) anlegen und prüfen
				mkdir -p "$_ap_dir/\$PLATFORM" "$_ap_dir/aarch64" "${_ap_state%/*}" 2>/dev/null
				[ "$(readlink "$_ap_safe" 2>/dev/null)" = "$_ap_te" ] || ln -sfn "$_ap_te" "$_ap_safe" 2>/dev/null
				[ "$(readlink "$_ap_dir/aarch64/libtermux-exec.so" 2>/dev/null)" = "$_ap_glibc" ] ||
					ln -sfn "$_ap_glibc" "$_ap_dir/aarch64/libtermux-exec.so" 2>/dev/null
				_ap_t=${_ap_state%/*}/shebang-test.$$
				printf '#!/usr/bin/env sh\necho agdeck-ok\n' > "$_ap_t" 2>/dev/null && chmod 700 "$_ap_t" 2>/dev/null
				_ap_res=fail
				# 1. Android-Programm: termux-exec muss über den wörtlichen Pfad wirken (Shebang-Test)
				if [ "$(LD_PRELOAD="$_ap_safe" "$_ap_p/bin/sh" -c "$_ap_t" 2>/dev/null)" = agdeck-ok ]; then
					_ap_res=ok
					# 2. glibc-Programm darf daran nicht scheitern
					if [ -x "$_ap_p/glibc/lib/ld-linux-aarch64.so.1" ] &&
						! LD_PRELOAD="$_ap_safe" "$_ap_p/glibc/lib/ld-linux-aarch64.so.1" \
							--library-path "$_ap_p/glibc/lib" "$_ap_glibc" >/dev/null 2>&1; then
						_ap_res=fail
					fi
				fi
				rm -f "$_ap_t"
				printf '%s %s\n' "$_ap_res" "$_ap_key" > "$_ap_state.$$" 2>/dev/null &&
					mv -f "$_ap_state.$$" "$_ap_state" 2>/dev/null
				[ "$_ap_res" = ok ] && _ap_out=$_ap_safe
				unset _ap_t _ap_res
				;;
		esac
	fi
	[ -n "$_ap_out" ] && printf '%s\n' "$_ap_out"
	unset _ap_p _ap_dir _ap_safe _ap_state _ap_te _ap_glibc _ap_out _ap_boot _ap_key _ap_old
	return 0
}

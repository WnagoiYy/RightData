#!/bin/sh
set -eu
pid=$1
app=$2
next=$3
stage=$4
log=$5
marker=$6
id=$7
old_version=$8
new_version=$9
case "$id" in ''|*[!0123456789abcdef]*) exit 1 ;; esac
[ "${#id}" -eq 32 ]
[ "$stage" = "${app%/*}/.rightdata-update-$id" ]
[ "$marker" = "${log%/*}/$id.ready" ]
case "$next" in "$stage"/extracted/*.app) ;; *) exit 1 ;; esac
backup="$stage/previous.app"
exec >>"$log" 2>&1

record() { printf '%s macos-update %s id=%s\n' "$(date -u +%FT%TZ)" "$1" "$id"; }
record handoff
for attempt in $(seq 1 30); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 1
done
if kill -0 "$pid" 2>/dev/null; then
    record previous_process_alive
    exit 1
fi
lock="${app%/*}/.rightdata-update-lock"
if ! mkdir "$lock"; then
    record another_update_in_progress
    exit 1
fi
trap 'rmdir "$lock"' EXIT
if [ "$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")" != "$old_version" ]; then
    record installed_version_changed
    /usr/bin/open "$app" || record launch_previous_failed
    exit 1
fi

if ! mv "$app" "$backup"; then
    record backup_failed
    /usr/bin/open "$app" || record launch_previous_failed
    exit 1
fi
if ! mv "$next" "$app"; then
    record replace_failed
    if mv "$backup" "$app"; then /usr/bin/open "$app" || record launch_previous_failed; fi
    exit 1
fi
record replaced
if ! /usr/bin/open -n "$app" --args --rightdata-update-id "$id"; then
    record launch_failed
    if mv "$app" "$next" && mv "$backup" "$app"; then
        record rollback
        /usr/bin/open "$app" || record launch_previous_failed
    else
        record rollback_failed
    fi
    exit 1
fi

for attempt in $(seq 1 45); do
    if [ -f "$marker" ]; then
        started_version=$(cat "$marker")
        if [ "$started_version" != "$new_version" ]; then
            record restart_version_mismatch_previous_bundle_retained
            exit 1
        fi
        record "restart_ok version=$started_version"
        rm -f "$marker"
        rm -rf "$stage"
        exit 0
    fi
    sleep 1
done
record restart_not_confirmed_previous_bundle_retained
exit 1

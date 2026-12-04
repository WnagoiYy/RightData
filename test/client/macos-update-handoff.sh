#!/bin/sh
set -eu

project=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
base=${RIGHTDATA_HANDOFF_TEST_TMP:-"$project/test/runtime"}
mkdir -p "$base"
fixture=$(mktemp -d "$base/macos-handoff.XXXXXXXX")
trap 'rm -rf "$fixture"' EXIT
export RIGHTDATA_HANDOFF_TEST_BIN="$fixture"
sed 's@/usr/bin/open@"$RIGHTDATA_HANDOFF_TEST_BIN/open"@g;s@/usr/bin/plutil@"$RIGHTDATA_HANDOFF_TEST_BIN/plutil"@g' \
    "$project/client/src-tauri/src/macos-update.sh" > "$fixture/apply.sh"

cat > "$fixture/open" <<'SH'
#!/bin/sh
case "$*" in
    *--rightdata-update-id*)
        if [ "$MODE" = rollback ]; then exit 1; fi
        if [ "$MODE" = mismatch ]; then printf '0.1.10'; else printf '0.1.11'; fi > "$READY"
        ;;
esac
SH
cat > "$fixture/plutil" <<'SH'
#!/bin/sh
printf '0.1.10'
SH
chmod 700 "$fixture/open" "$fixture/plutil"

id=0123456789abcdef0123456789abcdef
for MODE in success rollback mismatch; do
    export MODE
    root="$fixture/$MODE"
    app="$root/RightData Test.app"
    stage="$root/.rightdata-update-$id"
    next="$stage/extracted/RightData.app"
    export READY="$root/$id.ready"
    mkdir -p "$app/Contents" "$next"
    touch "$app/old" "$next/new" "$app/Contents/Info.plist"
    log="$root/update.log"
    status=0
    sh "$fixture/apply.sh" 2147483647 "$app" "$next" "$stage" "$log" "$READY" "$id" 0.1.10 0.1.11 || status=$?
    case "$MODE" in
        success)
            test "$status" -eq 0
            test -f "$app/new"
            test ! -e "$stage"
            grep -q 'restart_ok version=0.1.11' "$log"
            ;;
        rollback)
            test "$status" -ne 0
            test -f "$app/old"
            grep -q ' rollback id=' "$log"
            ;;
        mismatch)
            test "$status" -ne 0
            test -f "$stage/previous.app/old"
            grep -q 'restart_version_mismatch' "$log"
            ;;
    esac
    test ! -e "$root/.rightdata-update-lock"
    printf '%s verified\n' "$MODE"
done

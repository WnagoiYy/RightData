#!/bin/sh
set -eu
umask 077

id=$1
digest=$2
version=$3
root="$HOME/rightdata-mobile"
incoming="$root/.incoming/$id"
backup="$root/backups/$id"
release="$root/release"
candidate="$incoming/release"
debian=rightdata-debian
debian_root="$PREFIX/var/lib/proot-distro/containers/$debian/rootfs"

exec 9>"$root/.deploy.lock"
flock -n 9 || { echo 'Another RightData deployment is running.' >&2; exit 1; }
test "$(uname -m)" = aarch64
test "$(proot-distro login "$debian" -- dpkg --print-architecture)" = arm64
test -x "$release/rightdata"
test -d "$root/data"
test -f "$root/launch.sh"
test -f "$HOME/.termux/boot/rightdata-services"

probe_instance() {
    probe_host=$1
    shift
    curl --cacert "$root/tls/issuer.crt" --noproxy '*' -fsS --max-time 4 "https://$probe_host:8003/api/probe" 2>/dev/null |
        python -c 'import json,sys
try:
    doc=json.load(sys.stdin)
    data=doc["data"]
    if doc["code"]!="ok" or data["service"]!="RightData" or data["ready"] is not True or not data["instanceId"]:
        sys.exit(1)
    if len(sys.argv) > 1 and data.get("version") != sys.argv[1]:
        sys.exit(1)
    print(data["instanceId"])
except (ValueError, KeyError, TypeError):
    sys.exit(1)' "$@"
}

live_pid() {
    /system/bin/ps -A -o UID,PID,PPID,NAME |
        awk -v uid="$(id -u)" '$1 == uid && $4 == "rightdata" {print $2, $3}' |
        while read -r pid parent; do
            if [ "$(readlink "/proc/$pid/cwd" 2>/dev/null || true)" = "$debian_root" ] &&
                [ "$(readlink "/proc/$parent/exe" 2>/dev/null || true)" = "$PREFIX/bin/proot" ]; then
                printf '%s\n' "$pid"
            fi
        done
}

stop() {
    pid=$(live_pid)
    case "$pid" in
        '') return 0 ;;
        *[!0-9]*) echo 'Multiple RightData processes matched.' >&2; return 1 ;;
    esac
    kill -TERM "$pid"
    for wait in $(seq 1 45); do
        [ -z "$(live_pid)" ] && return 0
        sleep 1
    done
    echo 'RightData did not exit after SIGTERM.' >&2
    return 1
}

start() {
    # The child must release the deployment lock and detach from the SSH session.
    nohup setsid proot-distro login --bind "$root:/mnt/rightdata-mobile" "$debian" \
        -- /bin/sh /mnt/rightdata-mobile/launch.sh \
        9>&- </dev/null >>"$1" 2>&1 &
}

wait_ready() {
    for wait in $(seq 1 40); do
        if [ -n "$(live_pid)" ] && [ "$(probe_instance 127.0.0.1 "$@")" = "$instance" ]; then return 0; fi
        sleep 1
    done
    return 1
}

old_pid=$(live_pid)
case "$old_pid" in
    ''|*[!0-9]*) echo 'Expected one existing RightData process in PRoot.' >&2; exit 1 ;;
esac
instance=$(probe_instance 127.0.0.1)
data_dir_id=$(stat -c '%d:%i' "$root/data")
cd "$incoming"
printf '%s  package.tar.gz\n' "$digest" | sha256sum -c --status -
mkdir payload
python - "$version" <<'PY'
import json
import struct
import sys
import tarfile

files = {
    "rightdata", "build.json", "SHA256SUMS",
    "resource/duckdb/v2.0.1/linux_arm64/httpfs.duckdb_extension",
}
with tarfile.open("package.tar.gz", "r:gz") as package:
    members = [entry for entry in package.getmembers() if not entry.isdir()]
    if {entry.name for entry in members} != files or len(members) != len(files):
        raise SystemExit("Invalid release package contents.")
    if any(not entry.isfile() for entry in members):
        raise SystemExit("Invalid release package file type.")
    package.extractall("payload", members=members, filter="data")
with open("payload/build.json", encoding="utf-8") as manifest:
    build = json.load(manifest)
if (build["version"], build["platform"], build["arch"], build["duckdb"]) != (sys.argv[1], "linux", "arm64", "v2.0.1"):
    raise SystemExit("Unexpected release version or platform.")
with open("payload/rightdata", "rb") as binary:
    header = binary.read(20)
if header[:6] != b"\x7fELF\x02\x01" or struct.unpack_from("<H", header, 18)[0] != 183:
    raise SystemExit("The server binary is not Linux ARM64 ELF.")
PY
(cd payload && sha256sum -c --status SHA256SUMS)
mkdir -p "$root/backups"
mkdir "$backup"
cp -p "$root/launch.sh" "$HOME/.termux/boot/rightdata-services" "$backup/"
cp -a "$release" "$candidate"
install -m 700 payload/rightdata "$candidate/rightdata"
install -m 600 payload/build.json "$candidate/build.json"
extension=resource/duckdb/v2.0.1/linux_arm64/httpfs.duckdb_extension
install -D -m 600 "payload/$extension" "$candidate/$extension"

restore() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ "$status" -ne 0 ] && [ -d "$backup/release" ]; then
        echo "Release failed. Restoring $backup/release." >&2
        if stop && { [ ! -d "$release" ] || mv "$release" "$incoming/failed-release"; } &&
            cp -a "$backup/release" "$release"; then
            start "$backup/rollback.log"
            wait_ready && echo 'Previous release is ready.' >&2
        fi
    elif [ "$status" -ne 0 ] && [ -z "$(live_pid)" ]; then
        start "$backup/rollback.log"
        wait_ready && echo 'Previous release is ready.' >&2
    fi
    exit "$status"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM
stop
mv "$release" "$backup/release"
mv "$candidate" "$release"
start "$backup/startup.log"
wait_ready "$version" || { echo "The new release did not report version $version. Private startup log: $backup/startup.log" >&2; exit 1; }
new_pid=$(live_pid)
test "$new_pid" != "$old_pid"
tr '\000' '\n' <"/proc/$new_pid/environ" | grep -qx 'RIGHTDATA_ADDRESS=127.0.0.1:18003'
test "$(stat -c '%d:%i' "$root/data")" = "$data_dir_id"
cmp -s "$root/launch.sh" "$backup/launch.sh"
cmp -s "$HOME/.termux/boot/rightdata-services" "$backup/rightdata-services"
if [ -f "$backup/release/config.json" ]; then
    cmp -s "$release/config.json" "$backup/release/config.json"
fi
trap - EXIT HUP INT TERM

printf 'Version: %s linux/arm64\n' "$version"
printf 'Backup: %s\n' "$backup"
printf 'Binary SHA256: '
sha256sum "$release/rightdata" | cut -d ' ' -f 1
printf 'Build manifest: '
cat "$release/build.json"
echo 'Original database instance, data directory and startup configuration verified.'
if [ "$(probe_instance 192.168.3.30)" = "$instance" ]; then
    echo 'Phone self-check at 192.168.3.30:8003: ready'
else
    echo 'Phone self-check at 192.168.3.30:8003: failed'
fi
rm -f -- "$incoming/package.tar.gz"
rm -rf -- "$incoming/payload"
rmdir "$incoming"

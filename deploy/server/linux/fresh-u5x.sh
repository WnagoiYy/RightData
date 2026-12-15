#!/bin/sh
# Explicit destructive mode only. Never called by a routine update.
set -eu
umask 077
root="$HOME/rightdata-mobile"
cd "$root"
test "$(pwd -P)" = "$root"
test -x tls/gateway
test -s tls/issuer.key
test -f .incoming/fresh.tar.gz
test -f "$HOME/.termux/boot/rightdata-services"
test -n "$3"
exec 9>.deploy.lock
flock -n 9
echo "$1  .incoming/fresh.tar.gz" | sha256sum -c --status -
# Require the operator to confirm the existing data directory before replacing it.
old=$(stat -c '%d:%i' "$root/data")
test "$old" = "$3"
test ! -e .incoming/fresh
mkdir .incoming/fresh
tar -xzf .incoming/fresh.tar.gz -C .incoming/fresh
(
 cd .incoming/fresh
 sha256sum -c SHA256SUMS
 python -c 'import json,sys; m=json.load(open("build.json")); assert (m["version"],m["arch"])==(sys.argv[1],"arm64")' "$2"
 echo '{}' >config.json
)
test -x .incoming/fresh/rightdata
test ! -L release
test ! -L data
test ! -L backups
pid=$(/system/bin/ps -A -o UID,PID,NAME | awk -v uid="$(id -u)" '$1==uid && $3=="rightdata"{print $2}')
case "$pid" in ''|*[!0-9]*) exit 1;; esac
test "$(readlink "/proc/$pid/cwd")" = "$PREFIX/var/lib/proot-distro/containers/rightdata-debian/rootfs"
kill -TERM "$pid"
for n in $(seq 45); do [ ! -d "/proc/$pid" ] && break; sleep 1; done
test ! -d "/proc/$pid"
# Keep the old installation offline until the new instance passes verification.
mkdir .incoming/retired
mv data release master.key sample.password address launch.sh .incoming/retired/
mv .incoming/fresh release
mkdir data
head -c 32 /dev/urandom | base64 >master.key
head -c 32 /dev/urandom | base64 >sample.password
echo '127.0.0.1:18003' >address
cat >launch.sh <<'SH'
#!/bin/sh
set -eu
umask 077
root=/mnt/rightdata-mobile
cd "$root/release"
export RIGHTDATA_MASTER_KEY="$(cat "$root/master.key")"
export RIGHTDATA_TEST_PASSWORD="$(cat "$root/sample.password")"
export RIGHTDATA_ADDRESS=127.0.0.1:18003
export RIGHTDATA_COOKIE_SECURE=true
export RIGHTDATA_DATA_DIR="$root/data"
export GF_GCFG_FILE="$root/release/config.json"
export RIGHTDATA_TASK_CONCURRENCY=1
exec ./rightdata
SH
chmod 700 launch.sh
cat >tls/start.sh <<'SH'
#!/data/data/com.termux/files/usr/bin/bash
set -eu
umask 077
cd "$HOME/rightdata-mobile/tls"
if [ -s gateway.pid ] && [ "$(readlink "/proc/$(cat gateway.pid)/exe" 2>/dev/null || true)" = "$PWD/gateway" ]; then exit 0; fi
nohup setsid ./gateway </dev/null >>gateway.log 2>&1 9>&- &
SH
chmod 700 tls/start.sh
boot="$HOME/.termux/boot/rightdata-services"
grep -q '^if /system/bin/ps' "$boot"
if ! grep -q 'tls/start.sh' "$boot"; then
 sed -i '/^if \/system\/bin\/ps/i "$runtime/tls/start.sh"' "$boot"
fi
./tls/start.sh
nohup setsid proot-distro login --bind "$root:/mnt/rightdata-mobile" rightdata-debian -- /bin/sh /mnt/rightdata-mobile/launch.sh 9>&- </dev/null >rightdata.log 2>&1 &
for n in $(seq 90); do
 if [ "$(stat -c '%d:%i' "$root/data")" != "$old" ] && curl --noproxy '*' --cacert tls/issuer.crt --max-time 4 -fsS https://127.0.0.1:8003/api/probe 2>/dev/null | python -c 'import sys,json; d=json.load(sys.stdin)["data"]; assert d["ready"] and d["version"]==sys.argv[1] and d["service"]=="RightData" and d["apiVersion"]=="1";print(d["version"])' "$2" 2>/dev/null; then
   exit 0
 fi
 sleep 1
done
exit 1

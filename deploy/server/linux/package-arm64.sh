#!/bin/sh
set -eu

cd /source
case "${1:-}" in ''|*[!0-9.]* ) echo 'Invalid package version' >&2; exit 1 ;; esac
umask 022
export GOOS=linux GOARCH=arm64 CGO_ENABLED=1 CC=aarch64-linux-gnu-gcc CXX=aarch64-linux-gnu-g++
export CGO_LDFLAGS='-static-libstdc++ -static-libgcc'
export GOTELEMETRY=off
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
engine=v2.0.1
extension="resource/duckdb/$engine/linux_arm64/httpfs.duckdb_extension"
mkdir -p "$stage/$(dirname "$extension")"
curl --fail --silent --show-error --location --retry 3 --proto '=https' \
    "https://extensions.duckdb.org/$engine/linux_arm64/httpfs.duckdb_extension.gz" -o "$stage/httpfs.gz"
gzip -dc "$stage/httpfs.gz" > "$stage/$extension"
rm "$stage/httpfs.gz"
printf '%s  %s\n' d8bb1c0ecb28ca10c6be7d293f1518875bd1f0054beda8b5ffdde3b4436cbac3 "$stage/$extension" | sha256sum -c -

source_hash() {
    find server -type f \( -name '*.go' -o -name go.mod -o -name go.sum \
        -o -path 'server/app/assets/*' -o -path 'server/app/example-screens/*' \) \
        ! -path 'server/.staging/*' -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d ' ' -f 1
}
source_sha=$(source_hash)
(cd server && go build -mod=readonly -trimpath -buildvcs=false -ldflags "-X server/app.ReleaseVersion=$1" -o "$stage/rightdata" .)
test "$(source_hash)" = "$source_sha"
aarch64-linux-gnu-readelf -h "$stage/rightdata" | grep -q 'Machine:.*AArch64'
printf '{"version":"%s","platform":"linux","arch":"arm64","duckdb":"%s","sourceSha256":"%s"}\n' \
    "$1" "$engine" "$source_sha" > "$stage/build.json"
(cd "$stage" && sha256sum rightdata build.json "$extension" > SHA256SUMS)
tar -czf "$stage/release.tar.gz" -C "$stage" rightdata build.json SHA256SUMS resource
mkdir "$stage/check"
tar -xzf "$stage/release.tar.gz" -C "$stage/check"
(
    cd "$stage/check"
    sha256sum -c SHA256SUMS
    aarch64-linux-gnu-readelf -h rightdata | grep -q 'Machine:.*AArch64'
    aarch64-linux-gnu-readelf -h "$extension" | grep -q 'Machine:.*AArch64'
    export RIGHTDATA_ADDRESS=127.0.0.1:18003
    export RIGHTDATA_DATA_DIR="$PWD/test-data"
    export RIGHTDATA_DUCKDB_EXTENSION="$PWD/$extension"
    export RIGHTDATA_ADMIN_PASSWORD="$(cat /proc/sys/kernel/random/uuid)"
    export RIGHTDATA_MASTER_KEY="$(head -c 32 /dev/urandom | base64)"
    printf '{}\n' > config.json
    export GF_GCFG_FILE="$PWD/config.json"
    qemu-aarch64 -L /usr/aarch64-linux-gnu ./rightdata >server.log 2>&1 &
    server_pid=$!
    trap 'kill "$server_pid" 2>/dev/null || :; wait "$server_pid" 2>/dev/null || :' EXIT
    for attempt in $(seq 1 120); do
        if probe=$(curl -fsS --max-time 2 http://127.0.0.1:18003/api/probe 2>/dev/null) &&
            printf '%s' "$probe" | grep -Fq '"ready":true' &&
            printf '%s' "$probe" | grep -Fq "\"version\":\"$1\""; then
            echo 'Linux ARM64 package ready with the bundled offline httpfs extension'
            exit 0
        fi
        kill -0 "$server_pid" 2>/dev/null || break
        sleep 1
    done
    cat server.log >&2
    exit 1
)
cp "$stage/release.tar.gz" "/output/$2"

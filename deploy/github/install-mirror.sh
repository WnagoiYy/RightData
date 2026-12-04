#!/usr/bin/env bash
set -euo pipefail

version=$1
upload=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ $upload =~ ^/var/tmp/rightdata-mirror-[0-9.]+-[a-f0-9]+\.tar\.gz$ ]]
openresty=/opt/1panel/apps/openresty/openresty
site=$openresty/conf/conf.d/bollmonitor.conf
include=$openresty/conf/conf.d/rightdata-updates-locations.inc
proxy=1Panel-openresty-s5cK
root=$openresty/www/rightdata-updates
install -d -m 755 "$root/releases"
exec 9>"$root/.publish.lock"
flock 9
stage=$(mktemp -d "$openresty/www/.rightdata-release.XXXXXXXX")
trap 'rm -rf -- "$stage"; rm -f -- "$upload"' EXIT
tar -xzf "$upload" -C "$stage" --no-same-owner --no-same-permissions
(cd "$stage" && sha256sum --check --strict SHA256SUMS)

if [[ -L "$root/current" ]]; then
    active=$(readlink "$root/current")
    [[ "$active" =~ ^releases/v[0-9]+\.[0-9]+\.[0-9]+$ ]]
    latest=$(printf '%s\n' "${active#releases/v}" "$version" | sort -V | tail -1)
    [[ $latest == "$version" ]] || { echo "Mirror already serves a newer release: $active" >&2; exit 1; }
fi

docker exec "$proxy" nginx -t
if ! grep -Fq '/rightdata-updates-locations.inc;' "$site"; then
    backup=$(mktemp "$openresty/www/.rightdata-nginx.XXXXXXXX")
    cp -p "$site" "$backup"
    cat >"$include" <<'NGINX'
location ^~ /rightdata-updates/current/ {
    alias /www/rightdata-updates/current/;
    types { application/json json; }
    default_type application/octet-stream;
    add_header Cache-Control "no-store";
    autoindex off;
}
location ^~ /rightdata-updates/releases/ {
    alias /www/rightdata-updates/releases/;
    types { application/json json; }
    default_type application/octet-stream;
    add_header Cache-Control "public, max-age=31536000, immutable";
    autoindex off;
}
NGINX
    if ! python3 - "$site" <<'PY'
from pathlib import Path
import sys

site = Path(sys.argv[1])
text = site.read_text()
if text.count("server {") != 1:
    raise SystemExit("Expected one HTTPS server block")
include = "    include /usr/local/openresty/nginx/conf/conf.d/rightdata-updates-locations.inc;"
site.write_text(text.replace("server {", "server {\n" + include, 1))
PY
    then
        cp -p "$backup" "$site"
        rm -f -- "$backup" "$include"
        exit 1
    fi
    if ! docker exec "$proxy" nginx -t || ! docker exec "$proxy" nginx -s reload; then
        cp -p "$backup" "$site"
        rm -f -- "$backup" "$include"
        exit 1
    fi
    rm -f -- "$backup"
fi

release="$root/releases/v$version"
if [[ -d "$release" ]]; then
    (cd "$release" && sha256sum --check --strict "$stage/SHA256SUMS")
else
    chmod 755 "$stage"
    chmod 644 "$stage"/*
    mv -T -- "$stage" "$release"
fi
next="$root/.current.${upload##*-}"
ln -s "releases/v$version" "$next"
mv -Tf -- "$next" "$root/current"

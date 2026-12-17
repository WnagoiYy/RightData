#!/usr/bin/env bash
set -euo pipefail

test "$(id -u)" = 0
here=$(cd "$(dirname "$0")" && pwd)
image=node@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d
openresty=/opt/1panel/apps/openresty/openresty
root=$openresty/www/rightdata-updates
config=$openresty/conf/conf.d
proxy=1Panel-openresty-s5cK
runtime=/opt/rightdata/mirror-upload
account=rightdata-mirror

test -s "$here/upload.token"
test -s "$here/update-public-key.pub"
test -f "$config/rightdata-updates-locations.inc"
docker image inspect "$image" >/dev/null
docker exec "$proxy" nginx -t
id "$account" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$account"
uid=$(id -u "$account")
gid=$(id -g "$account")
install -d -m 755 "$runtime" "$root" "$root/releases"
chown "$uid:$gid" "$root" "$root/releases"
install -m 644 "$here/mirror-server.mjs" "$here/mirror-files.mjs" "$here/update-public-key.pub" "$runtime/"
install -m 400 -o "$uid" "$here/upload.token" "$runtime/upload.token"
truncate -s 0 "$here/upload.token"

cat > /etc/systemd/system/rightdata-mirror-upload.service <<EOF
[Unit]
Description=RightData update mirror uploader
Requires=docker.service
After=docker.service

[Service]
ExecStart=/usr/bin/docker run --rm --name rightdata-mirror-upload --log-opt max-size=10m --log-opt max-file=3 --network host --user $uid:$gid --read-only --cap-drop ALL --security-opt no-new-privileges -v $runtime:/app:ro -v $root:/mirror -e RIGHTDATA_MIRROR_ROOT=/mirror -e RIGHTDATA_MIRROR_URL=https://39.106.128.14/rightdata-updates -e RIGHTDATA_MIRROR_TOKEN_FILE=/app/upload.token -e RIGHTDATA_MIRROR_KEY_FILE=/app/update-public-key.pub $image node /app/mirror-server.mjs
ExecStop=/usr/bin/docker stop rightdata-mirror-upload
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable rightdata-mirror-upload.service
systemctl restart rightdata-mirror-upload.service
for attempt in $(seq 1 20); do
    if curl -fsS --max-time 2 http://127.0.0.1:18091/rightdata-upload/healthz; then break; fi
    sleep 1
done
curl -fsS --max-time 3 http://127.0.0.1:18091/rightdata-upload/healthz

location=$config/rightdata-updates-locations.inc
backup=$(mktemp "$runtime/nginx.XXXXXXXX")
cp -p "$location" "$backup"
if ! grep -Fq 'location ^~ /rightdata-upload/' "$location"; then
    cat >> "$location" <<'NGINX'

location ^~ /rightdata-upload/ {
    client_max_body_size 256m;
    client_body_timeout 120s;
    proxy_request_buffering off;
    proxy_pass http://127.0.0.1:18091;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_read_timeout 180s;
    proxy_send_timeout 180s;
}
NGINX
fi
if ! docker exec "$proxy" nginx -t || ! docker exec "$proxy" nginx -s reload; then
    cp -p "$backup" "$location"
    exit 1
fi
for attempt in $(seq 1 10); do
    if curl -fsS --max-time 5 https://39.106.128.14/rightdata-upload/healthz | grep -Fxq '{"code":"rightdata-mirror"}'; then
        echo 'HTTPS upload endpoint is ready.'
        exit 0
    fi
    sleep 1
done
exit 1

# Included inside the existing HTTPS server for 39.106.128.14.
location ^~ /v1/servers/ {
    client_max_body_size 16k;
    proxy_pass http://127.0.0.1:18090;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_connect_timeout 3s;
    proxy_read_timeout 10s;
    proxy_send_timeout 10s;
    add_header Cache-Control "no-store" always;
}

location = /rightdata-discovery/healthz {
    proxy_pass http://127.0.0.1:18090/healthz;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_connect_timeout 3s;
    proxy_read_timeout 5s;
    add_header Cache-Control "no-store" always;
}

# The relay only sees encrypted QUIC packets. The admission webhook remains local.
location = /relay {
    proxy_pass https://127.0.0.1:18093;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;
    proxy_connect_timeout 3s;
}

location = /ping {
    proxy_pass https://127.0.0.1:18093;
    proxy_connect_timeout 3s;
    proxy_read_timeout 5s;
}

location ^~ /v1/phone/ {
    proxy_pass http://127.0.0.1:18090;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 150s;
    proxy_send_timeout 150s;
}

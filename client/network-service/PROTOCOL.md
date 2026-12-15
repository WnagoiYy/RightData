# RightData network protocols

The service owns transport and device identity. Tauri owns each user's business session. The service does not store passwords, business tokens, bodies or database results.

## Local control

Windows named pipe: `\\.\pipe\rightdata-network-v1`. Test instances select another pipe with `RIGHTDATA_NETWORK_PIPE`. Remote pipe clients are rejected. The DACL grants access only to SYSTEM, Administrators and the installation-bound controller SID, excluding permission to create pipe instances. Other interactive users cannot change the shared target or read the loopback proxy credential. Each connection carries one request and one response. A frame is a 4-byte big-endian length followed by UTF-8 JSON, at most 64 KiB.

macOS uses `~/Library/Application Support/RightData/network/network.sock` with the same framing. The service is a per-user LaunchAgent; directory mode is 0700, socket mode is 0600, and both peers check the current UID. An exclusive lock prevents duplicate service processes; only an owned stale socket is removed during crash recovery. Debug clients can select an absolute `RIGHTDATA_NETWORK_SOCKET` without starting the installed service. The service survives desktop-client exit but stops at user logout.

Request: `{ "v":1, "id":"uuid", "op":"status|configure|start|stop|autostart|logs", "config":{}, "autoStart":false, "limit":50, "offset":0 }`.

Response: `{ "v":1, "id":"same uuid", "ok":true, "data":{} }`, or `{ "v":1, "id":"same uuid", "ok":false, "error":{"code":"...","message":"..."} }`.

`configure` takes `{serverUrl, discoveryUrl?, allowPublicRelay}`. Legacy values of `allowPublicRelay` are ignored and status always reports false. `stop` pauses local transport and registration without terminating the control connection; `start` resumes it. `autostart` changes Windows SCM startup or macOS LaunchAgent login startup and persists the explicit user preference. On macOS the plist change applies at the next login without stopping the current process. `status` and configuration commands return `{running,enabled,autoStart,deviceId,serverUrl,discoveryUrl,allowPublicRelay,proxyUrl,proxyToken,mode,ready,peerId?,lastError?}`.

The proxy token is for the native caller only. Do not send it to the WebView or persist it in browser storage. Configure reqwest with the loopback proxy and HTTP Basic credentials `rightdata:<proxyToken>`. The loopback proxy accepts one HTTP/1.1 request per connection for the exact configured backend authority. Allowed paths are `/api/v1/*`, `/api/probe`, `/api/api.json` and `/api/docs/session`. It rejects CONNECT, upgrades, ambiguous framing, traversal and other origins. For an HTTPS backend the native client explicitly passes the effective port and `X-RightData-TLS: 1` on the authenticated loopback hop. The service removes this header, verifies the backend certificate and hostname, and encrypts the request before it leaves the device. An HTTP backend supports direct connections only.

The local hop remains single-use. Requests up to 16 KiB except HEAD can reuse one idle HTTP/1.1 upstream session for 15 seconds. A config generation change, pause, route change, stale health or invalid response prevents reuse. Larger uploads and HEAD retain the streaming transport. A timed-out peer connection can retry one empty GET to probe, datasets, current user or menus before response headers. A write can only be resubmitted if Hyper returns the original unsent message.

The directory key is lowercase SHA-256 hex of the UTF-8 normalized origin. URL parsing canonicalizes host case and default ports. Only an HTTPS origin can register or use a peer. An external client can look up a route before any successful direct probe. Both sides compute the key locally. The receiving node checks it and verifies API readiness. TLS hostname verification remains mandatory.

## Peer streams

The peer ALPN is `rightdata/api-tls/2`. Each stream starts with a framed JSON request `{v:1,op:"backend-api-tls",addressKey:"...",targetAlias:"backend"}`. The receiving node verifies its direct probe and address key, requires an HTTPS backend, and accepts a TLS handshake only for the configured destination. The requester cannot choose another host or port. API validation occurs on the originating device before TLS. The peer cannot inspect encrypted paths or credentials. Business authentication remains on the backend. Each device uses a persistent iroh Ed25519 identity. Setup, connections, concurrent streams and idle time are bounded.

Both ends need the updated network service. They connect directly using private, shared, unique-local or loopback addresses. Public relaying and external iroh address lookup stay disabled. The discovery server only exchanges signed leases and never carries API traffic.

## Discovery

Signed registration and lookup use `/v1/servers/{addressKey}/nodes/{endpointId}` and the parent collection. Leases last 60 seconds and refresh every 30 seconds while discovery is configured and the backend is directly ready. See `deploy/discovery/README.md` for the canonical signature format. Discovery receives neither backend URLs nor business credentials. A node registers only while its own backend is directly ready. Expired leases disappear automatically.

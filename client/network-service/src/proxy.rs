use crate::network::Network;
use anyhow::{Context, Result, ensure};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use url::Url;

struct ProxyRequest {
    length: u64,
    first_bytes: Vec<u8>,
}

fn parse_header(header: &[u8], expected: &Url, authorization: &str) -> Result<ProxyRequest> {
    let text = std::str::from_utf8(header).context("代理请求头无效")?;
    let mut lines = text
        .strip_suffix("\r\n\r\n")
        .context("请求头不完整")?
        .split("\r\n");
    let start = lines
        .next()
        .context("请求行缺失")?
        .split(' ')
        .collect::<Vec<_>>();
    ensure!(
        start.len() == 3
            && start[2] == "HTTP/1.1"
            && matches!(
                start[0],
                "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"
            ),
        "不支持的请求"
    );
    // Only an absolute, single API request is accepted. TLS is established by
    // this service after validation, never by granting CONNECT to a caller.
    let raw = start[1];
    ensure!(
        raw.is_ascii() && !raw.bytes().any(|c| c.is_ascii_control() || c == b'\\'),
        "请求目标无效"
    );
    let target = Url::parse(raw)?;
    let authority = &expected[url::Position::BeforeHost..url::Position::AfterPort];
    let local_authority = if expected.scheme() == "https" {
        format!(
            "{}:{}",
            expected.host_str().context("主机缺失")?,
            expected.port_or_known_default().unwrap_or(443)
        )
    } else {
        authority.to_string()
    };
    let local = Url::parse(&format!("http://{local_authority}"))?;
    let wire_authority = &local[url::Position::BeforeHost..url::Position::AfterPort];
    ensure!(
        target.origin() == local.origin()
            && target.username().is_empty()
            && target.password().is_none()
            && target.fragment().is_none()
            && raw.starts_with(&format!("http://{wire_authority}/")),
        "代理目标不匹配"
    );
    let path = target.path();
    let original = raw.split('?').next().unwrap_or_default();
    ensure!(
        original == format!("http://{wire_authority}{path}")
            && !path.contains("//")
            && !path.contains(';')
            && ![
                "%2f", "%5c", "%2e", "%25", "%00", "%0d", "%0a", "%3f", "%23"
            ]
            .iter()
            .any(|code| path.to_ascii_lowercase().contains(code))
            && (matches!(path, "/api/probe" | "/api/api.json" | "/api/docs/session")
                || path.starts_with("/api/v1/")
                || (start[0] == "GET" && matches!(path,
                    "/api/swagger/assets/swagger-ui.css" | "/api/swagger/assets/swagger-ui-bundle.js"))),
        "仅允许访问业务 API"
    );
    let mut auth = None;
    let mut host = None;
    let mut length = None;
    let mut tls = false;
    let mut kept = String::new();
    for line in lines {
        let (name, value) = line.split_once(':').context("代理请求头无效")?;
        ensure!(
            !name.is_empty()
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !value.bytes().any(|c| c.is_ascii_control() && c != b'\t'),
            "代理请求头无效"
        );
        let value = value.trim();
        let name = name.to_ascii_lowercase();
        match name.as_str() {
            "proxy-authorization" => ensure!(auth.replace(value).is_none(), "重复认证"),
            "host" => ensure!(host.replace(value).is_none(), "重复主机"),
            "x-rightdata-tls" => {
                ensure!(!tls && value == "1", "协议不匹配");
                tls = true;
            }
            "connection" | "proxy-connection" => ensure!(
                matches!(value.to_ascii_lowercase().as_str(), "keep-alive" | "close"),
                "连接方式无效"
            ),
            "content-length" => {
                ensure!(
                    length.is_none() && value.bytes().all(|b| b.is_ascii_digit()),
                    "请求长度无效"
                );
                length = Some(value.parse::<u64>()?);
            }
            "upgrade" | "te" | "expect" | "transfer-encoding" | "trailer" | "forwarded"
            | "x-original-url" | "x-rewrite-url" => anyhow::bail!("不允许该请求头"),
            _ => {
                ensure!(
                    !name.starts_with("x-forwarded-") && !name.starts_with("proxy-"),
                    "不允许的代理头"
                );
                kept.push_str(line);
                kept.push_str("\r\n");
            }
        }
    }
    ensure!(
        auth == Some(authorization)
            && host == Some(wire_authority)
            && tls == (expected.scheme() == "https"),
        "代理认证或目标不匹配"
    );
    if let Some(n) = length {
        kept.push_str(&format!("Content-Length: {n}\r\n"));
    }
    let route = &target[url::Position::BeforePath..url::Position::AfterQuery];
    let head = format!(
        "{} {route} HTTP/1.1\r\nHost: {authority}\r\n{kept}Connection: close\r\n\r\n",
        start[0]
    );
    Ok(ProxyRequest {
        length: length.unwrap_or(0),
        first_bytes: head.into_bytes(),
    })
}

fn tls_connector() -> Result<tokio_rustls::TlsConnector> {
    use tokio_rustls::rustls::{ClientConfig, RootCertStore};
    static CONNECTOR: std::sync::OnceLock<tokio_rustls::TlsConnector> = std::sync::OnceLock::new();
    if let Some(value) = CONNECTOR.get() {
        return Ok(value.clone());
    }
    use tokio_rustls::rustls::pki_types::{CertificateDer, pem::PemObject};
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from_pem_slice(include_bytes!(
        "../../platform/rightdata-ca.crt"
    ))?)?;
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("RIGHTDATA_TEST_CA_PEM") {
        ensure!(
            std::path::Path::new(&path).is_absolute(),
            "测试证书必须为绝对路径"
        );
        roots.add(CertificateDer::from_pem_file(path)?)?;
    }
    let config = ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(CONNECTOR
        .get_or_init(|| tokio_rustls::TlsConnector::from(Arc::new(config)))
        .clone())
}

use crate::network::{Config, Tunnel};
use http_body_util::{BodyExt, Full};
use hyper::{
    Request,
    body::{Body, Bytes},
    client::conn::http1,
};
use hyper_util::rt::TokioIo;
use tokio::sync::{Mutex, watch};

type Sender = http1::SendRequest<Full<Bytes>>;
type Route = (String, Option<String>);

// Bound the number of small requests dialing a peer simultaneously. Waiting
// callers can pick up a just-returned TLS session instead of opening another.
type Pool = Arc<Upstreams>;
struct Upstreams {
    idle: Mutex<Vec<Idle>>,
    requests: tokio::sync::Semaphore,
}
struct Idle {
    route: Route,
    sender: Sender,
    changes: watch::Receiver<()>,
    since: tokio::time::Instant,
}
const IDLE: Duration = Duration::from_secs(15);

async fn open(service: &Network, config: &Config, target: &Url) -> Result<(Tunnel, Route)> {
    let (stream, mode, peer) = service.connect_backend(config).await?;
    let route = (mode, peer);
    if target.scheme() != "https" {
        return Ok((stream, route));
    }
    let name = tokio_rustls::rustls::pki_types::ServerName::try_from(
        target
            .host_str()
            .context("主机缺失")?
            .trim_matches(['[', ']'])
            .to_string(),
    )?;
    let connector = tls_connector()?;
    let handshake = connector.connect(name.clone(), stream);
    tokio::pin!(handshake);
    if route.0 == "direct" && config.discovery_url.is_some() {
        match tokio::time::timeout(Duration::from_secs(3), &mut handshake).await {
            Ok(result) => return Ok((Box::new(result?), route)),
            Err(_) => {
                // No HTTP bytes have been sent. Keep a slow LAN usable, and
                // never change routes on certificate or hostname rejection.
                let fallback = async {
                    let (peer, mode, id) = service.fallback_after_timeout(config).await?;
                    let tls = connector.connect(name, peer).await?;
                    Ok::<(Tunnel, Route), anyhow::Error>((Box::new(tls), (mode, id)))
                };
                return tokio::time::timeout(Duration::from_secs(7), async {
                    tokio::select! {
                        direct = &mut handshake => Ok((Box::new(direct?) as Tunnel, route)),
                        peer = fallback => match peer {
                            Ok(result) => Ok(result),
                            Err(_) => Ok((Box::new(handshake.await?) as Tunnel, route)),
                        }
                    }
                })
                .await?;
            }
        }
    }
    let tls = tokio::time::timeout(Duration::from_secs(10), handshake).await??;
    Ok((Box::new(tls), route))
}

async fn take_idle(pool: &Pool, service: &Network, config: &Config) -> Option<Idle> {
    let route = service.reusable_route(config).await?;
    // The last opened peer is not the only usable peer. Rotate established
    // tunnels without crossing a route mode or configuration change.
    loop {
        let idle = {
            let mut entries = pool.idle.lock().await;
            if entries.is_empty() { return None; }
            entries.remove(0)
        };
        if idle.route.0 != route.0 || idle.changes.has_changed().ok() != Some(false)
            || idle.since.elapsed() >= IDLE || !idle.sender.is_ready()
        {
            continue;
        }
        if let Some(peer) = &idle.route.1
            && !service.can_reuse_peer(peer).await
        {
            continue;
        }
        return Some(idle);
    }
}

async fn put_idle(pool: &Pool, mut idle: Idle) {
    if idle.sender.ready().await.is_err() || idle.changes.has_changed().unwrap_or(true) {
        return;
    }
    idle.since = tokio::time::Instant::now();
    // Leave room for streaming uploads and uncached requests.
    // Reuse completed LAN connections from a burst. Never dial speculatively
    // or borrow additional peer slots. Discard obsolete routes first.
    let limit = if idle.route.1.is_some() { crate::network::tunnel_capacity() / 2 } else { 2 };
    let mut entries = pool.idle.lock().await;
    entries.retain(|entry| entry.route.0 == idle.route.0
        && entry.changes.has_changed().ok() == Some(false)
        && entry.since.elapsed() < IDLE && entry.sender.is_ready());
    if entries.len() >= limit {
        let discard = entries.len() + 1 - limit;
        entries.drain(..discard);
    }
    entries.push(idle);
}

async fn send_small(
    service: &Network,
    pool: &Pool,
    config: &Config,
    target: &Url,
    request: Request<Full<Bytes>>,
) -> Result<(Idle, hyper::Response<hyper::body::Incoming>)> {
    let mut request = request;
    if let Some(mut idle) = take_idle(pool, service, config).await {
        // A failed peer may have disappeared while idle. Only retry a read before
        // response headers, or a request Hyper proves never left its queue.
        let retry = (request.method() == hyper::Method::GET
            && request.body().is_end_stream()
            && matches!(
                request.uri().path(),
                "/api/probe" | "/api/v1/datasets" | "/api/v1/auth/me" | "/api/v1/menus"
                    | "/api/v1/users" | "/api/v1/configs" | "/api/v1/permission-menus"
            ))
        .then(|| request.clone());
        let sending = idle.sender.try_send_request(request);
        // A killed UDP peer has no FIN. Bound the wait only for short,
        // repeatable metadata reads, never for queries, uploads or writes.
        let result = if retry.is_some() && idle.route.1.is_some() {
            tokio::time::timeout(Duration::from_secs(3), sending)
                .await
                .ok()
        } else {
            Some(sending.await)
        };
        match result {
            Some(Ok(response)) => return Ok((idle, response)),
            failure => {
                if failure.is_none() && let Some(peer) = &idle.route.1 {
                    service.note_peer_timeout(peer).await;
                    pool.idle.lock().await.retain(|other| other.route != idle.route);
                }
                request = failure
                    .and_then(|r| r.err()?.take_message())
                    .or(retry)
                    .context("后端连接已中断")?;
            }
        }
    }
    let changes = service.config_changes();
    let (stream, route) = open(service, config, target).await?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let response = sender.send_request(request).await?;
    Ok((
        Idle {
            sender,
            route,
            changes,
            since: tokio::time::Instant::now(),
        },
        response,
    ))
}

// Hyper validates upstream framing and decodes transfer chunks. Reframe each
// chunk for the single local response so truncated streams stay detectable.
async fn forward_response(
    client: &mut TcpStream,
    response: hyper::Response<hyper::body::Incoming>,
) -> Result<()> {
    let (parts, mut body) = response.into_parts();
    let mut head = format!("HTTP/1.1 {}\r\nConnection: close\r\n", parts.status).into_bytes();
    let chunked = parts.headers.contains_key("transfer-encoding");
    for (name, value) in &parts.headers {
        if matches!(
            name.as_str(),
            "connection" | "keep-alive" | "proxy-connection"
        ) {
            continue;
        }
        head.extend_from_slice(name.as_str().as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(value.as_bytes());
        head.extend_from_slice(b"\r\n");
    }
    head.extend_from_slice(b"\r\n");
    client.write_all(&head).await?;
    while let Some(frame) = body.frame().await {
        let frame = frame?;
        if let Some(data) = frame.data_ref().filter(|d| !d.is_empty()) {
            if chunked {
                client
                    .write_all(format!("{:x}\r\n", data.len()).as_bytes())
                    .await?;
            }
            client.write_all(data).await?;
            if chunked {
                client.write_all(b"\r\n").await?;
            }
        }
        if let Some(trailers) = frame.trailers_ref().filter(|_| chunked) {
            client.write_all(b"0\r\n").await?;
            for (name, value) in trailers {
                client.write_all(name.as_str().as_bytes()).await?;
                client.write_all(b": ").await?;
                client.write_all(value.as_bytes()).await?;
                client.write_all(b"\r\n").await?;
            }
            client.write_all(b"\r\n").await?;
            return Ok(());
        }
    }
    if chunked {
        client.write_all(b"0\r\n\r\n").await?;
    }
    Ok(())
}

async fn handle(service: Arc<Network>, mut client: TcpStream, pool: Pool) -> Result<()> {
    let mut bytes = Vec::new();
    let header_end = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            ensure!(bytes.len() <= 16384, "代理请求头超限");
            if let Some(index) = bytes.windows(4).position(|value| value == b"\r\n\r\n") {
                return Ok::<_, anyhow::Error>(index + 4);
            }
            let mut chunk = [0u8; 1024];
            let count = client.read(&mut chunk).await?;
            ensure!(count > 0, "代理请求未完成");
            bytes.extend_from_slice(&chunk[..count]);
        }
    })
    .await??;
    let config = service.config_snapshot().await;
    let target = Url::parse(&config.server_url)?;
    let request = match parse_header(
        &bytes[..header_end],
        &target,
        &service.proxy_authorization(),
    )
    .and_then(|req| {
        ensure!(
            (bytes.len() - header_end) as u64 <= req.length,
            "不允许多条请求"
        );
        Ok(req)
    }) {
        Ok(request) => request,
        Err(error) => {
            let _ = client
                .write_all(
                    b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
            return Err(error);
        }
    };
    // Keep uploads streaming with bounded memory. Buffer only small requests,
    // before acquiring a tunnel so slow clients cannot pin peer slots.
    if request.length <= 16 * 1024 && !request.first_bytes.starts_with(b"HEAD ") {
        let mut body = bytes.split_off(header_end);
        let received = body.len();
        body.resize(request.length as usize, 0);
        tokio::time::timeout(
            Duration::from_secs(300),
            client.read_exact(&mut body[received..]),
        )
        .await??;
        let mut lines = std::str::from_utf8(&request.first_bytes)?.split("\r\n");
        let mut start = lines.next().context("缺少请求行")?.split_whitespace();
        let mut builder = Request::builder()
            .method(start.next().context("缺少方法")?)
            .uri(start.next().context("缺少路径")?);
        for line in lines.take_while(|line| !line.is_empty()) {
            let (key, val) = line.split_once(':').context("缺少请求头")?;
            if !key.eq_ignore_ascii_case("connection") {
                builder = builder.header(key, val.trim().as_bytes());
            }
        }
        let upstream = builder.body(Full::new(Bytes::from(body)))?;
        let _permit = if service.reusable_route(&config).await.is_some_and(|route| route.1.is_some()) {
            match tokio::time::timeout(Duration::from_secs(8), pool.requests.acquire()).await {
                Ok(permit) => Some(permit?),
                Err(_) => {
                    // Nothing was sent upstream. Do not replay a delayed write.
                    let body = r#"{"code":"relay_busy","message":"中转请求排队超时，请稍后重试","data":null}"#;
                    let response = format!(
                        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                    client.write_all(response.as_bytes()).await?;
                    return Ok(());
                }
            }
        } else {
            None
        };
        let (idle, response) = match send_small(&service, &pool, &config, &target, upstream).await {
            Ok(value) => value,
            Err(error) => return unavailable(&mut client, error, false).await,
        };
        forward_response(&mut client, response).await?;
        put_idle(&pool, idle).await;
        return Ok(());
    }
    let mut tunnel = match open(&service, &config, &target).await {
        Ok((stream, _)) => stream,
        Err(error) => return unavailable(&mut client, error, request.first_bytes.starts_with(b"HEAD ")).await,
    };
    tunnel.write_all(&request.first_bytes).await?;
    tunnel.write_all(&bytes[header_end..]).await?;
    let pending = request.length - (bytes.len() - header_end) as u64;
    let mut body = (&mut client).take(pending);
    let upload_seconds = if request.first_bytes.starts_with(b"POST /api/v1/data-files/package/restore ") {
        3600
    } else {
        300
    };
    let sent = tokio::time::timeout(
        Duration::from_secs(upload_seconds),
        tokio::io::copy(&mut body, &mut tunnel),
    )
    .await??;
    ensure!(sent == pending, "请求体不完整");
    tunnel.flush().await?;
    let response = tokio::io::copy(&mut tunnel, &mut client).await;
    let _ = tunnel.shutdown().await;
    response?;
    Ok(())
}

async fn unavailable(client: &mut TcpStream, error: anyhow::Error, head: bool) -> Result<()> {
    let body = serde_json::json!({"code":"backend_unavailable", "message":"暂时无法连接服务，请稍后重试", "data":null}).to_string();
    let response = format!(
        "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
        body.len(),
        if head { "" } else { &body }
    );
    let _ = client.write_all(response.as_bytes()).await;
    Err(error)
}

pub async fn serve(service: Arc<Network>, listener: TcpListener) -> Result<()> {
    let pool = Arc::new(Upstreams {
        idle: Mutex::new(Vec::new()),
        requests: tokio::sync::Semaphore::new(crate::network::tunnel_capacity()),
    });
    let mut changes = service.config_changes();
    let mut cleanup = tokio::time::interval(IDLE);
    loop {
        let pool = pool.clone();
        // Backpressure stays in the bounded TCP backlog. Never accept a
        // connection only to reset it because all local workers are busy.
        let permit = service.local_slots.clone().acquire_owned().await?;
        let (client, _) = tokio::select! {
            accepted = listener.accept() => accepted?,
            _ = changes.changed() => {
                pool.idle.lock().await.clear();
                continue;
            }
            _ = cleanup.tick() => {
                pool.idle.lock().await.retain(|entry| entry.since.elapsed() < IDLE);
                continue;
            }
        };
        let service = service.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = handle(service, client, pool).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn direct_bursts_reuse_two_connections_and_drop_stale_routes() {
        let pool = Arc::new(Upstreams {
            idle: Mutex::new(Vec::new()),
            requests: tokio::sync::Semaphore::new(2),
        });
        let (changes, _) = watch::channel(());
        let mut backends = Vec::new();
        for i in 0..4 {
            if i == 3 { changes.send_replace(()); }
            let (stream, backend) = tokio::io::duplex(1024);
            backends.push(backend);
            let (sender, connection) = http1::handshake(TokioIo::new(stream)).await.unwrap();
            tokio::spawn(async move { let _ = connection.await; });
            put_idle(&pool, Idle {
                route: ("direct".into(), None), sender,
                changes: changes.subscribe(), since: tokio::time::Instant::now(),
            }).await;
            assert_eq!(pool.idle.lock().await.len(), [1, 2, 2, 1][i]);
        }
    }

    #[tokio::test]
    async fn downstream_chunks_are_complete_only_after_a_valid_response() {
        for complete in [true, false] {
            let (upstream, mut backend) = tokio::io::duplex(2048);
            let (mut sender, connection) = http1::handshake(TokioIo::new(upstream)).await.unwrap();
            tokio::spawn(async move {
                let _ = connection.await;
            });
            tokio::spawn(async move {
                let mut request = [0; 512];
                backend.read(&mut request).await.unwrap();
                backend
                    .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n")
                    .await
                    .unwrap();
                if complete {
                    backend.write_all(b"0\r\n\r\n").await.unwrap();
                }
            });
            let response = sender
                .send_request(Request::new(Full::new(Bytes::new())))
                .await
                .unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut reader = TcpStream::connect(listener.local_addr().unwrap())
                .await
                .unwrap();
            let (mut writer, _) = listener.accept().await.unwrap();
            assert_eq!(
                forward_response(&mut writer, response).await.is_ok(),
                complete
            );
            drop(writer);
            let mut wire = String::new();
            reader.read_to_string(&mut wire).await.unwrap();
            assert_eq!(wire.ends_with("3\r\nabc\r\n0\r\n\r\n"), complete);
        }
    }
    #[test]
    fn proxy_is_authenticated_and_fixed_target() {
        let target = Url::parse("http://127.0.0.1:8003").unwrap();
        let valid = b"GET http://127.0.0.1:8003/api/probe HTTP/1.1\r\nHost: 127.0.0.1:8003\r\nProxy-Authorization: Basic secret\r\n\r\n";
        let request = parse_header(valid, &target, "Basic secret").unwrap();
        let result = String::from_utf8(request.first_bytes).unwrap();
        assert!(result.starts_with("GET /api/probe HTTP/1.1"));
        assert!(!result.contains("secret"));
        assert!(parse_header(valid, &target, "Basic different").is_err());
        assert!(
            parse_header(
                valid,
                &Url::parse("http://other:8003").unwrap(),
                "Basic secret"
            )
            .is_err()
        );
        assert!(
            parse_header(
                &String::from_utf8_lossy(valid)
                    .replace("/api/probe", "/private")
                    .into_bytes(),
                &target,
                "Basic secret"
            )
            .is_err()
        );
    }
    #[test]
    fn reject_non_api_tunnels_and_ambiguous_framing() {
        let target = Url::parse("http://127.0.0.1:8003").unwrap();
        let req = "GET http://127.0.0.1:8003/api/probe HTTP/1.1\r\nHost: 127.0.0.1:8003\r\nProxy-Authorization: Basic secret\r\n\r\n";
        for asset in ["swagger-ui.css", "swagger-ui-bundle.js"] {
            let get = req.replace("/api/probe", &format!("/api/swagger/assets/{asset}"));
            assert!(parse_header(get.as_bytes(), &target, "Basic secret").is_ok());
            assert!(parse_header(get.replace("GET ", "POST ").as_bytes(), &target, "Basic secret").is_err());
        }
        for path in [
            "/api/swagger/assets/other.js",
            "/api/swagger/assets/swagger-ui.css/extra",
            "/",
            "/api/other",
            "/api/v1/../probe",
            "/api/v1/%2e%2e/private",
            "/api/v1/a%2fb",
            "/api/v1//b",
            "/api/v1/%255c",
            "/api/probe#bad",
        ] {
            assert!(
                parse_header(
                    req.replace("/api/probe", path).as_bytes(),
                    &target,
                    "Basic secret"
                )
                .is_err(),
                "{path}"
            );
        }
        for head in [
            "Content-Length: 2\r\nContent-Length: 2",
            "Transfer-Encoding: chunked",
            "Upgrade: websocket",
            "Connection: upgrade",
            "Host: other",
            "X-Forwarded-Host: other",
            "Proxy-Authorization: Basic secret",
            "X-RightData-TLS: 1",
        ] {
            assert!(
                parse_header(
                    req.replace("\r\n\r\n", &format!("\r\n{head}\r\n\r\n"))
                        .as_bytes(),
                    &target,
                    "Basic secret"
                )
                .is_err(),
                "{head}"
            );
        }
        assert!(
            parse_header(
                req.replace("GET", "CONNECT").as_bytes(),
                &target,
                "Basic secret"
            )
            .is_err()
        );
        let https = Url::parse("https://127.0.0.1:8003").unwrap();
        assert!(parse_header(req.as_bytes(), &https, "Basic secret").is_err());
        let tls = req
            .replace("GET", "POST")
            .replace("/api/probe", "/api/v1/query?q=%25")
            .replace(
                "Host:",
                "X-RightData-TLS: 1\r\nContent-Length: 123\r\nHost:",
            );
        let parsed = parse_header(tls.as_bytes(), &https, "Basic secret").unwrap();
        assert_eq!(parsed.length, 123);
        assert!(
            !String::from_utf8(parsed.first_bytes)
                .unwrap()
                .contains("RightData-TLS")
        );
    }
}

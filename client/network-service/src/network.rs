use crate::{
    control::{read_frame, write_frame},
    discovery,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use iroh::{Endpoint, SecretKey, endpoint::{Connection, presets}};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    sync::{Mutex, RwLock, Semaphore, watch},
};
use url::Url;

pub const ALPN: &[u8] = b"rightdata/api-tls/2";
const LOG_LIMIT: usize = 2000;
const FORWARD_ACTION: &str = "forward";
const LOCAL_TUNNEL_LIMIT: usize = 64;
const PEER_CONNECTION_LIMIT: usize = 24;
const PEER_CONNECTIONS_PER_DEVICE: usize = 2;
const PEER_TUNNEL_LIMIT: usize = 48;
const PEER_TUNNELS_PER_DEVICE: usize = 8;

pub(crate) fn tunnel_capacity() -> usize {
    #[cfg(debug_assertions)]
    if std::env::var_os("RIGHTDATA_TEST_CA_PEM").is_some()
        && let Ok(value) = std::env::var("RIGHTDATA_TEST_TUNNELS")
        && let Ok(limit @ 2..=32) = value.parse::<usize>()
    {
        return limit;
    }
    PEER_TUNNELS_PER_DEVICE
}
const PEER_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const PEER_ATTEMPT_LIMIT: usize = 3;
const PEER_UNKNOWN_LATENCY_MS: f64 = 250.0;
const PEER_INFLIGHT_PENALTY_MS: f64 = 250.0;
const PEER_BACKOFF_BASE_MS: u64 = 250;
const PEER_BACKOFF_MAX_MS: u64 = 8_000;
const PEER_EWMA_NEW_SAMPLE_WEIGHT: f64 = 0.25;
const STARTUP_PREFERENCE_VERSION: u8 = 1;
const DISCOVERY_RENEWAL_INTERVAL: Duration = Duration::from_secs(30);
const MAINTENANCE_RETRY_INTERVAL: Duration = Duration::from_secs(20);
const ON_DEMAND_HEALTH_MAX_AGE: Duration = Duration::from_secs(25);
const DIRECT_PROBE_GRACE: Duration = Duration::from_secs(60);
const FAILED_PROBE_RETRY: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartupPreferenceDocument {
    version: u8,
    auto_start: bool,
}

fn startup_preference_bytes(auto_start: bool) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec_pretty(&StartupPreferenceDocument {
        version: STARTUP_PREFERENCE_VERSION,
        auto_start,
    })?)
}

fn parse_startup_preference(bytes: &[u8]) -> Result<bool> {
    let document: StartupPreferenceDocument =
        serde_json::from_slice(bytes).context("本机开机启动偏好损坏")?;
    ensure!(
        document.version == STARTUP_PREFERENCE_VERSION,
        "本机开机启动偏好版本不兼容"
    );
    Ok(document.auto_start)
}

fn should_default_enable_autostart(preference: Option<bool>, actual: bool) -> bool {
    preference.is_none() && !actual
}

async fn read_startup_preference(root: &Path) -> Result<Option<bool>> {
    match tokio::fs::read(root.join("startup.json")).await {
        Ok(bytes) => parse_startup_preference(&bytes).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("无法读取本机开机启动偏好"),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub server_url: String,
    pub discovery_url: Option<String>,
    pub allow_public_relay: bool,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    published_addresses: Option<String>,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            server_url: crate::build_defaults::SERVER_URL.into(),
            discovery_url: Some(crate::build_defaults::DISCOVERY_URL.into()),
            allow_public_relay: false,
            enabled: true,
            published_addresses: None,
        }
    }
}
impl Config {
    fn relay_config(&self) -> Option<&Self> {
        (self.server_url.starts_with("https://") && self.discovery_url.is_some()).then_some(self)
    }

    pub fn address_key(&self) -> String {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(self.server_url.as_bytes()))
    }

    fn direct_url(&self) -> String {
        // Integration tests model two different LANs on one loopback device.
        #[cfg(debug_assertions)]
        if let Ok(port) = std::env::var("RIGHTDATA_TEST_LOOPBACK_PORT")
            && let Ok(port) = port.parse::<u16>()
            && let Ok(mut url) = Url::parse(&self.server_url)
            && port != 0
            && (url.host_str() == Some("localhost")
                || (std::env::var_os("RIGHTDATA_TEST_OFFLINE_LAN").is_some()
                    && url.set_ip_host(std::net::Ipv4Addr::LOCALHOST.into()).is_ok()))
            && url.set_port(Some(port)).is_ok()
        {
            return url.as_str().trim_end_matches('/').into();
        }
        self.server_url.clone()
    }
    pub fn validate(&mut self) -> Result<()> {
        self.allow_public_relay = false;
        let url = validate_url(&self.server_url, false)?;
        self.server_url = url.as_str().trim_end_matches('/').into();
        if let Some(discovery) = self
            .discovery_url
            .as_ref()
            .filter(|value| !value.trim().is_empty())
        {
            self.discovery_url = Some(
                validate_url(discovery, true)?
                    .as_str()
                    .trim_end_matches('/')
                    .into(),
            );
        } else {
            self.discovery_url = None;
        }
        Ok(())
    }
}

pub fn validate_url(raw: &str, discovery: bool) -> Result<Url> {
    let url = Url::parse(raw.trim()).context("服务地址无效")?;
    ensure!(
        matches!(url.scheme(), "http" | "https") && url.host_str().is_some(),
        "仅支持 HTTP 或 HTTPS 服务地址"
    );
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "地址不能包含凭据、查询参数或片段"
    );
    ensure!(
        url.path() == "/" || url.path().is_empty(),
        "服务地址不能包含业务路径"
    );
    if discovery && url.scheme() != "https" {
        ensure!(
            url.host_str().is_some_and(|host| host == "localhost"
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())),
            "公网发现服务必须使用 HTTPS"
        );
    }
    Ok(url)
}

#[derive(Clone, Default)]
struct Health {
    ready: bool,
    reachable: bool,
    mode: String,
    peer_id: Option<String>,
    error: Option<String>,
    checked: Option<Instant>,
    direct_successes: u8,
    direct_validated: Option<Instant>,
}

fn record_direct_probe_success(health: &mut Health) {
    health.checked = Some(Instant::now());
    health.direct_validated = health.checked;
    health.reachable = true;
    health.error = None;
    if health.ready && health.mode == "peer" && health.direct_successes == 0 {
        health.direct_successes = 1;
        return;
    }
    health.ready = true;
    health.mode = "direct".into();
    health.peer_id = None;
    health.direct_successes = 0;
}

fn record_direct_probe_failure(health: &mut Health, reachable: bool, error: String) {
    health.checked = Some(Instant::now());
    health.reachable = reachable;
    health.direct_successes = 0;
    health.direct_validated = None;
    if health.ready && health.mode == "peer" {
        health.error = None;
        return;
    }
    health.ready = false;
    health.mode = "disconnected".into();
    health.peer_id = None;
    health.error = Some(error);
}

fn record_transient_probe_failure(health: &mut Health, reachable: bool, error: String) {
    // A recently verified route remains usable during a transient probe failure.
    // This never extends identity verification indefinitely or replays a request.
    if health.ready
        && health.mode == "direct"
        && health
            .direct_validated
            .is_some_and(|at| at.elapsed() <= DIRECT_PROBE_GRACE)
    {
        health.checked = Some(Instant::now());
        health.error = Some(error);
        return;
    }
    record_direct_probe_failure(health, reachable, error);
}

pub trait TunnelIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> TunnelIo for T {}
pub type Tunnel = Box<dyn TunnelIo>;

async fn limiter_for(
    limits: &Mutex<HashMap<String, Weak<Semaphore>>>,
    peer_id: &str,
    permits: usize,
) -> Arc<Semaphore> {
    let mut limits = limits.lock().await;
    limits.retain(|_, limiter| limiter.strong_count() > 0);
    if let Some(limiter) = limits.get(peer_id).and_then(Weak::upgrade) {
        return limiter;
    }
    let limiter = Arc::new(Semaphore::new(permits));
    limits.insert(peer_id.to_owned(), Arc::downgrade(&limiter));
    limiter
}

fn valid_client_hello(header: &[u8; 6]) -> bool {
    matches!(header, [22, 3, 1..=3, _, _, 1])
        && (4..=16384).contains(&u16::from_be_bytes([header[3], header[4]]))
}

async fn copy_with_activity(
    reader: &mut (impl AsyncRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    activity: watch::Sender<[u64; 2]>,
    direction: usize,
    transferred: Option<&AtomicU64>,
) -> std::io::Result<()> {
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return writer.shutdown().await;
        }
        let mut remaining = &buffer[..count];
        while !remaining.is_empty() {
            let written = writer.write(remaining).await?;
            if written == 0 {
                return Err(std::io::ErrorKind::WriteZero.into());
            }
            if let Some(total) = transferred {
                total.fetch_add(written as u64, Ordering::Relaxed);
            }
            activity.send_modify(|bytes| {
                bytes[direction] = bytes[direction].saturating_add(written as u64);
            });
            remaining = &remaining[written..];
        }
    }
}

async fn relay_with_idle_timeout(
    upstream_reader: &mut (impl AsyncRead + Unpin),
    upstream_writer: &mut (impl AsyncWrite + Unpin),
    downstream_reader: &mut (impl AsyncRead + Unpin),
    downstream_writer: &mut (impl AsyncWrite + Unpin),
    idle_timeout: Duration,
    transferred: Option<&AtomicU64>,
) -> (Result<()>, [u64; 2]) {
    let (activity, mut observed) = watch::channel([0, 0]);
    let transfer = async {
        tokio::try_join!(
            copy_with_activity(upstream_reader, upstream_writer, activity.clone(), 0, transferred),
            copy_with_activity(downstream_reader, downstream_writer, activity.clone(), 1, transferred),
        )?;
        Ok(())
    };
    tokio::pin!(transfer);
    let timer = tokio::time::sleep(idle_timeout);
    tokio::pin!(timer);
    let result = loop {
        tokio::select! {
            result = &mut transfer => break result,
            _ = observed.changed() => {
                timer.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
            },
            _ = &mut timer => break Err(anyhow::anyhow!("节点隧道空闲超时")),
        }
    };
    let bytes = *observed.borrow();
    (result, bytes)
}

struct ActiveStream(Arc<AtomicUsize>);
impl ActiveStream {
    fn new(count: Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self(count)
    }
}
impl Drop for ActiveStream {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

// One QUIC connection carries independent bidirectional TLS tunnels. Keep the
// dial lock per peer and release it before negotiating individual streams.
#[derive(Debug)]
struct PeerSession {
    connection: Mutex<Option<Connection>>,
    slots: Arc<Semaphore>,
}

impl PeerSession {
    async fn connection(&self, endpoint: &Endpoint, node: &discovery::Node, existing_only: bool) -> Result<Connection> {
        let mut cached = self.connection.lock().await;
        if let Some(connection) = cached.as_ref().filter(|c| c.close_reason().is_none()) {
            return Ok(connection.clone());
        }
        ensure!(!existing_only, "节点租约已过期");
        let connection = endpoint.connect(node.address()?, ALPN).await?;
        *cached = Some(connection.clone());
        Ok(connection)
    }
}

#[derive(Debug)]
struct PeerStats {
    session: Arc<PeerSession>,
    remote_penalty_ms: f64,
    latency_ewma_ms: Option<f64>,
    consecutive_failures: u32,
    backoff_until: Option<Instant>,
    inflight: Arc<AtomicUsize>,
}

impl PeerStats {
    fn new() -> Self {
        Self {
            session: Arc::new(PeerSession {
                connection: Mutex::new(None),
                slots: Arc::new(Semaphore::new(tunnel_capacity())),
            }),
            remote_penalty_ms: 0.0,
            latency_ewma_ms: None,
            consecutive_failures: 0,
            backoff_until: None,
            inflight: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn available(&self, now: Instant) -> bool {
        self.backoff_until.is_none_or(|until| now >= until)
    }

    fn update_load(&mut self, load: Option<&discovery::Load>) {
        self.remote_penalty_ms = load.map_or(0.0, |load| {
            let used = load.active as f64 / load.capacity.max(1) as f64;
            // Occupancy dominates. Throughput alone does not imply saturation.
            1000.0 * used.clamp(0.0, 1.0).powi(2)
                + (load.kib_per_sec as f64 / 128.0).min(80.0)
        });
    }

    fn score(&self, now: Instant) -> f64 {
        // A dead node can remain listed for a lease. Prefer a healthy alternative
        // but allow immediate recovery after backoff when it is the only route.
        let recently_failed = self.backoff_until.is_some_and(|until| now.saturating_duration_since(until) < Duration::from_secs(60));
        self.latency_ewma_ms.unwrap_or(PEER_UNKNOWN_LATENCY_MS)
            + self.remote_penalty_ms
            + if recently_failed { 5_000.0 } else { 0.0 }
            + self.inflight.load(Ordering::Relaxed) as f64 * PEER_INFLIGHT_PENALTY_MS
    }
}

#[derive(Default)]
struct PeerSelector {
    peers: HashMap<String, PeerStats>,
    checked_local: Option<Instant>,
}

impl PeerSelector {
    fn sync_candidates(&mut self, candidate_ids: &[String]) {
        let active = candidate_ids.iter().cloned().collect::<HashSet<_>>();
        self.peers
            .retain(|id, stats| active.contains(id) || stats.inflight.load(Ordering::Relaxed) > 0);
        for id in candidate_ids {
            self.peers.entry(id.clone()).or_insert_with(PeerStats::new);
        }
    }

    fn reserve_best(
        &mut self,
        candidate_ids: &[String],
        attempted: &HashSet<String>,
        now: Instant,
    ) -> Option<(String, PeerLoad)> {
        let selected = candidate_ids
            .iter()
            .filter(|id| !attempted.contains(*id))
            .filter_map(|id| {
                self.peers
                    .get(id)
                    .filter(|stats| stats.available(now))
                    .map(|stats| (id, stats.score(now)))
            })
            .min_by(|(left_id, left_score), (right_id, right_score)| {
                left_score
                    .total_cmp(right_score)
                    .then_with(|| left_id.cmp(right_id))
            })?
            .0
            .clone();
        let stats = self.peers.get(&selected)?;
        Some((selected, PeerLoad::reserve(stats)))
    }

    fn record_success(&mut self, id: &str, latency: Duration) {
        let stats = self
            .peers
            .entry(id.to_owned())
            .or_insert_with(PeerStats::new);
        let sample = latency.as_secs_f64() * 1_000.0;
        stats.latency_ewma_ms = Some(match stats.latency_ewma_ms {
            Some(previous) => {
                previous * (1.0 - PEER_EWMA_NEW_SAMPLE_WEIGHT)
                    + sample * PEER_EWMA_NEW_SAMPLE_WEIGHT
            }
            None => sample,
        });
        stats.consecutive_failures = 0;
        stats.backoff_until = None;
    }

    fn record_failure(&mut self, id: &str, now: Instant) {
        let stats = self
            .peers
            .entry(id.to_owned())
            .or_insert_with(PeerStats::new);
        stats.consecutive_failures = stats.consecutive_failures.saturating_add(1);
        let shift = stats.consecutive_failures.saturating_sub(1).min(5);
        let backoff_ms = PEER_BACKOFF_BASE_MS
            .saturating_mul(1u64 << shift)
            .min(PEER_BACKOFF_MAX_MS);
        stats.backoff_until = Some(now + Duration::from_millis(backoff_ms));
    }
}

struct PeerLoad {
    count: Arc<AtomicUsize>,
    session: Arc<PeerSession>,
}

impl PeerLoad {
    fn reserve(stats: &PeerStats) -> Self {
        stats.inflight.fetch_add(1, Ordering::Relaxed);
        Self { count: stats.inflight.clone(), session: stats.session.clone() }
    }
}

impl Drop for PeerLoad {
    fn drop(&mut self) {
        self.count.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Default)]
struct Directory {
    nodes: Vec<discovery::Node>,
    updated: Option<Instant>,
    attempted: Option<Instant>,
    failures: u32,
    pending: Option<tokio::task::JoinHandle<Result<Vec<discovery::Node>>>>,
}

impl Drop for Directory {
    fn drop(&mut self) {
        if let Some(task) = &self.pending { task.abort(); }
    }
}

pub struct Network {
    pub root: PathBuf,
    pub config: RwLock<Config>,
    endpoint: RwLock<Option<Endpoint>>,
    relay_endpoint: RwLock<Option<Endpoint>>,
    relay_enabled: Mutex<bool>,
    pub key: SecretKey,
    pub client: reqwest::Client,
    health: RwLock<Health>,
    probe_lock: Mutex<()>,
    proxy_address: RwLock<Option<SocketAddr>>,
    proxy_token: String,
    transition: RwLock<()>,
    pub local_slots: Arc<Semaphore>,
    peer_slots: Arc<Semaphore>,
    peer_connections: Arc<Semaphore>,
    peer_stream_limits: Mutex<HashMap<String, Weak<Semaphore>>>,
    peer_connection_limits: Mutex<HashMap<String, Weak<Semaphore>>>,
    peer_selector: Mutex<PeerSelector>,
    discovered: Mutex<Directory>,
    registration: Mutex<Option<(Instant, bool)>>,
    transferred: AtomicU64,
    logs: Mutex<VecDeque<Value>>,
    logs_dirty: AtomicBool,
    config_changes: watch::Sender<()>,
    log_changes: watch::Sender<()>,
    log_flush_lock: Mutex<()>,
    auto_start: RwLock<bool>,
    startup_preference: RwLock<Option<bool>>,
}

impl Network {
    pub async fn open(root: PathBuf) -> Result<Arc<Self>> {
        tokio::fs::create_dir_all(&root).await?;
        #[cfg(unix)]
        crate::launch_agent::ensure_private_dir(&root)?;
        let config_file = root.join("network.json");
        let stored_config = match tokio::fs::read(&config_file).await {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        let mut config: Config = match &stored_config {
            Some(bytes) => crate::connection_address::decode_document(bytes).context("网络服务配置损坏")?,
            None => Config::default(),
        };
        crate::build_defaults::apply_published_addresses(
            &mut config.published_addresses,
            &mut config.server_url,
            &mut config.discovery_url,
        );
        config.validate()?;
        let encoded_config = crate::connection_address::encode_document(&config)?;
        if stored_config.as_deref() != Some(encoded_config.as_slice()) {
            write_atomic(&config_file, &encoded_config).await?;
        }
        let key_path = root.join("device.key");
        let key = match tokio::fs::read(&key_path).await {
            Ok(bytes) => SecretKey::from_bytes(
                &bytes
                    .try_into()
                    .map_err(|_| anyhow::anyhow!("设备身份文件损坏"))?,
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let key = SecretKey::generate();
                write_atomic(&key_path, &key.to_bytes()).await?;
                key
            }
            Err(error) => return Err(error.into()),
        };
        let mut token = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut token);
        let mut client_builder = reqwest::Client::builder()
            .add_root_certificate(reqwest::Certificate::from_pem(include_bytes!("../../platform/rightdata-ca.crt"))?)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(5));
        #[cfg(debug_assertions)]
        if let Some(path) = std::env::var_os("RIGHTDATA_TEST_CA_PEM") {
            let path = PathBuf::from(path);
            ensure!(path.is_absolute(), "RIGHTDATA_TEST_CA_PEM 必须为绝对路径");
            client_builder = client_builder.add_root_certificate(reqwest::Certificate::from_pem(
                &tokio::fs::read(path).await?,
            )?);
        }
        let client = client_builder.build()?;
        let log_path = root.join("network.jsonl");
        let log_file_size = tokio::fs::metadata(&log_path)
            .await
            .map(|meta| meta.len())
            .unwrap_or(0);
        let existing_logs = if log_file_size <= 8 * 1024 * 1024 {
            tokio::fs::read_to_string(log_path)
                .await
                .unwrap_or_default()
        } else {
            String::new()
        };
        let mut existing_logs = existing_logs
            .lines()
            .rev()
            .take(LOG_LIMIT)
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect::<Vec<Value>>();
        existing_logs.reverse();
        let startup_preference = read_startup_preference(&root).await?;
        #[cfg(windows)]
        let auto_start = crate::windows_service::query_auto_start().unwrap_or(false);
        #[cfg(target_os = "macos")]
        let auto_start = startup_preference.unwrap_or(false);
        #[cfg(not(any(windows, target_os = "macos")))]
        let auto_start = false;
        let (log_changes, mut changed) = watch::channel(());
        let network = Arc::new(Self {
            root,
            config: RwLock::new(config),
            endpoint: RwLock::new(None),
            relay_endpoint: RwLock::new(None),
            relay_enabled: Mutex::new(false),
            key,
            client,
            health: RwLock::new(Health::default()),
            probe_lock: Mutex::new(()),
            proxy_address: RwLock::new(None),
            proxy_token: STANDARD.encode(token),
            transition: RwLock::new(()),
            local_slots: Arc::new(Semaphore::new(LOCAL_TUNNEL_LIMIT)),
            peer_slots: Arc::new(Semaphore::new(PEER_TUNNEL_LIMIT)),
            peer_connections: Arc::new(Semaphore::new(PEER_CONNECTION_LIMIT)),
            peer_stream_limits: Mutex::new(HashMap::new()),
            peer_connection_limits: Mutex::new(HashMap::new()),
            peer_selector: Mutex::new(PeerSelector::default()),
            discovered: Mutex::new(Directory::default()),
            registration: Mutex::new(None),
            transferred: AtomicU64::new(0),
            logs: Mutex::new(existing_logs.into()),
            logs_dirty: AtomicBool::new(false),
            config_changes: watch::channel(()).0,
            log_changes,
            log_flush_lock: Mutex::new(()),
            auto_start: RwLock::new(auto_start),
            startup_preference: RwLock::new(startup_preference),
        });
        network.rebind().await?;
        let logger = Arc::downgrade(&network);
        tokio::spawn(async move {
            while changed.changed().await.is_ok() {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let Some(service) = logger.upgrade() else {
                    break;
                };
                service.flush_logs().await;
            }
        });
        Ok(network)
    }

    pub async fn set_proxy(&self, address: SocketAddr) {
        *self.proxy_address.write().await = Some(address);
    }
    pub async fn config_snapshot(&self) -> Config {
        self.config.read().await.clone()
    }
    pub async fn reusable_route(&self, expected: &Config) -> Option<(String, Option<String>)> {
        let _guard = self.transition.read().await;
        if !expected.enabled || *self.config.read().await != *expected {
            return None;
        }
        let health = self.health.read().await;
        (health.ready && !should_refresh_health_on_demand(&health))
            .then(|| (health.mode.clone(), health.peer_id.clone()))
    }
    pub async fn can_reuse_peer(&self, id: &str) -> bool {
        if id == "phone" || id.starts_with("relay:") {
            let current = self.health.read().await.peer_id.clone();
            if self.peer_selector.lock().await.checked_local.is_none_or(|t| t.elapsed() >= Duration::from_secs(15)) {
                return false;
            }
            if id == "phone" { return current.as_deref() == Some("phone"); }
            if !current.is_some_and(|p| p.starts_with("relay:")) { return false; }
        }
        let selector = self.peer_selector.lock().await;
        selector.peers.get(id).is_some_and(|stats| stats.backoff_until.is_none())
    }

    pub fn config_changes(&self) -> watch::Receiver<()> {
        self.config_changes.subscribe()
    }
    pub fn proxy_authorization(&self) -> String {
        format!(
            "Basic {}",
            STANDARD.encode(format!("rightdata:{}", self.proxy_token))
        )
    }
    pub fn device_id(&self) -> String {
        self.key.public().to_string()
    }
    pub async fn endpoint(&self) -> Result<Endpoint> {
        self.endpoint
            .read()
            .await
            .clone()
            .context("本机网络服务已暂停")
    }
    pub async fn status(&self) -> Value {
        let config = self.config.read().await.clone();
        let health = self.health.read().await.clone();
        let proxy = self
            .proxy_address
            .read()
            .await
            .map(|value| format!("http://{value}"));
        let peer_path = if health.peer_id.as_deref() == Some("phone") { Some("phone") } else if let Some(id) = &health.peer_id {
            let session = self.peer_selector.lock().await.peers.get(id).map(|p| p.session.clone());
            session.and_then(|s| {
                let guard = s.connection.try_lock().ok()?;
                let connection = guard.as_ref()?;
                connection.paths().iter().find(|p| p.is_selected()).map(|p| if p.is_ip() { "p2p" } else { "relay" })
            })
        } else { None };
        json!({"peerPath":peer_path,"running":true,"enabled":config.enabled,"autoStart":*self.auto_start.read().await,"deviceId":self.device_id(),"serverUrl":config.server_url,"discoveryUrl":config.discovery_url,"allowPublicRelay":config.allow_public_relay,"proxyUrl":proxy,"proxyToken":self.proxy_token,"mode":if config.enabled { health.mode } else { "disconnected".into() },"ready":config.enabled && health.ready,"peerId":health.peer_id.as_deref().map(|id| id.strip_prefix("relay:").unwrap_or(id)),"lastError":health.error})
    }
    pub async fn configure(self: &Arc<Self>, mut config: Config) -> Result<Value> {
        config.validate()?;
        let _guard = self.transition.write().await;
        config.published_addresses = self.config.read().await.published_addresses.clone();
        if *self.config.read().await != config {
            self.apply_config(config).await?;
        }
        Ok(self.status().await)
    }
    async fn apply_config(self: &Arc<Self>, config: Config) -> Result<()> {
        self.unregister().await;
        let changed = {
            let old = self.config.read().await;
            old.allow_public_relay != config.allow_public_relay
                || old.discovery_url != config.discovery_url
                || old.enabled != config.enabled
                || old.server_url != config.server_url
        };
        write_atomic(
            &self.root.join("network.json"),
            &crate::connection_address::encode_document(&config)?,
        )
        .await?;
        *self.config.write().await = config;
        self.config_changes.send_replace(());
        *self.health.write().await = Health::default();
        *self.peer_selector.lock().await = PeerSelector::default();
        *self.discovered.lock().await = Directory::default();
        if changed {
            self.rebind().await?;
        }
        let _ = self.refresh_health().await;
        Ok(())
    }
    pub async fn enable(self: &Arc<Self>, enabled: bool) -> Result<Value> {
        let _guard = self.transition.write().await;
        let mut config = self.config.read().await.clone();
        config.enabled = enabled;
        self.apply_config(config).await?;
        Ok(self.status().await)
    }
    pub async fn set_autostart(&self, enabled: bool) -> Result<Value> {
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = enabled;
            bail!("开机启动仅支持已安装的 Windows 服务");
        }
        #[cfg(target_os = "macos")]
        {
            let _guard = self.transition.write().await;
            crate::launch_agent::set_auto_start(&self.root, enabled)?;
            write_atomic(
                &self.root.join("startup.json"),
                &startup_preference_bytes(enabled)?,
            )
            .await?;
            *self.startup_preference.write().await = Some(enabled);
            *self.auto_start.write().await = enabled;
            Ok(self.status().await)
        }
        #[cfg(windows)]
        {
            let _guard = self.transition.write().await;
            write_atomic(
                &self.root.join("startup.json"),
                &startup_preference_bytes(enabled)?,
            )
            .await?;
            *self.startup_preference.write().await = Some(enabled);
            crate::windows_service::set_auto_start(enabled)
                .map_err(|error| anyhow::anyhow!(error.to_string()))?;
            *self.auto_start.write().await = enabled;
            Ok(self.status().await)
        }
    }
    // The directory authorizes this identity before we open a WebSocket.
    // A LAN-only setup never contacts any third-party relay or DNS service.
    pub async fn enable_relay(&self) -> Result<()> {
        let mut enabled = self.relay_enabled.lock().await;
        if !*enabled {
            let endpoint = self.relay_endpoint.read().await.clone().context("中转端点未启动")?;
            let url: iroh::RelayUrl = discovery::RELAY.parse()?;
            let mut cfg = iroh::RelayConfig::from(url.clone());
            cfg.quic = None;
            endpoint.insert_relay(url, Arc::new(cfg)).await;
            *enabled = true;
        }
        Ok(())
    }

    async fn rebind(self: &Arc<Self>) -> Result<()> {
        *self.relay_enabled.lock().await = false;
        if let Some(relay) = self.relay_endpoint.write().await.take() { relay.close().await; }
        if let Some(endpoint) = self.endpoint.write().await.take() {
            endpoint.close().await;
        }
        let config = self.config.read().await.clone();
        if !config.enabled {
            return Ok(());
        }
        let builder = Endpoint::builder(presets::Minimal)
            .secret_key(self.key.clone())
            .alpns(vec![ALPN.to_vec()])
            .clear_address_lookup();
        let endpoint = builder.clear_relay_transports().bind().await.context("无法启动内网端点")?;
        if config.discovery_url.as_deref() == Some(discovery::RELAY) {
            // Relay-only transport has no UDP socket or public address discovery.
            let relay = Endpoint::builder(presets::Minimal)
                .secret_key(self.key.clone()).alpns(vec![ALPN.to_vec()])
                .clear_address_lookup().clear_ip_transports()
                .relay_mode(iroh::RelayMode::Custom(iroh::RelayMap::empty()))
                .bind().await?;
            *self.relay_endpoint.write().await = Some(relay.clone());
            let service = self.clone();
            tokio::spawn(async move { service.accept_peers(relay).await; });
        }
        *self.endpoint.write().await = Some(endpoint.clone());
        let service = self.clone();
        tokio::spawn(async move {
            service.accept_peers(endpoint).await;
        });
        Ok(())
    }
    pub async fn refresh_health(&self) -> Result<()> {
        let started = Instant::now();
        let _probe = self.probe_lock.lock().await;
        {
            let health = self.health.read().await;
            if health.checked.is_some_and(|at| at >= started) && health.mode != "peer" {
                if health.error.is_none() && health.direct_validated.is_some_and(|at| at >= started) {
                    return Ok(());
                }
                bail!("{}", health.error.as_deref().unwrap_or("服务探测未成功"));
            }
        }
        let config = self.config.read().await.clone();
        ensure!(config.enabled, "本机网络服务已暂停");
        let mut transient = false;
        let mut reachable = false;
        let checked: Result<()> = async {
            let mut response = self
                .client
                .get(format!("{}/api/probe", config.direct_url()))
                .send()
                .await
                .map_err(|error| {
                    transient = true;
                    anyhow::anyhow!(if error.is_timeout() {
                        "服务探测超时"
                    } else if error.is_connect() {
                        "服务探测连接失败"
                    } else {
                        "服务探测请求失败"
                    })
                })?;
            reachable = true;
            let status = response.status();
            transient = status.is_server_error() || matches!(status.as_u16(), 408 | 429);
            ensure!(status.is_success(), "服务探测返回 HTTP {}", status.as_u16());
            ensure!(
                response
                    .content_length()
                    .is_none_or(|length| length <= 65536),
                "服务探测响应超限"
            );
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                transient = true;
                anyhow::anyhow!(if error.is_timeout() {
                    "服务探测读取超时"
                } else {
                    "服务探测读取中断"
                })
            })? {
                ensure!(body.len() + chunk.len() <= 65536, "服务探测响应超限");
                body.extend_from_slice(&chunk);
            }
            let envelope: Value =
                serde_json::from_slice(&body).context("服务探测响应不是有效 JSON")?;
            let value = envelope
                .get("data")
                .filter(|_| envelope.get("code").and_then(Value::as_str) == Some("ok"))
                .unwrap_or(&envelope);
            ensure!(
                value
                    .get("service")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.eq_ignore_ascii_case("rightdata")),
                "服务类型不匹配"
            );
            ensure!(
                value.get("ready").and_then(Value::as_bool) == Some(true),
                "服务尚未就绪"
            );
            ensure!(value.get("apiVersion").and_then(Value::as_str) == Some("1"), "服务接口版本不兼容");
            Ok(())
        }
        .await;
        {
            let current_config = self.config.read().await;
            ensure!(*current_config == config, "网络设置已变更，请重试请求");
            let mut health = self.health.write().await;
            match &checked {
                Ok(()) => {
                    record_direct_probe_success(&mut health);
                }
                Err(error) if transient => {
                    record_transient_probe_failure(&mut health, reachable, error.to_string())
                }
                Err(error) => {
                    record_direct_probe_failure(&mut health, reachable, error.to_string())
                }
            }
        }
        checked
    }
    pub async fn connect_backend(
        &self,
        expected: &Config,
    ) -> Result<(Tunnel, String, Option<String>)> {
        let _setup = self.transition.read().await;
        let config = self.config.read().await.clone();
        ensure!(&config == expected, "网络设置已变更，请重试请求");
        ensure!(config.enabled, "本机网络服务已暂停");
        let stale = {
            let health = self.health.read().await;
            should_refresh_health_on_demand(&health)
        };
        let relay = config.relay_config();
        if stale && let Some(relay) = relay {
            // Give LAN a head start. A slow but working LAN must remain usable
            // when the directory or all advertised peers are unavailable.
            let probe = self.refresh_health();
            tokio::pin!(probe);
            if tokio::time::timeout(Duration::from_millis(650), &mut probe).await.is_err() {
                let peer = self.connect_peer(relay);
                tokio::pin!(peer);
                tokio::select! {
                    result = &mut peer => match result {
                        Ok(route) => return Ok(route),
                        Err(error) => if probe.await.is_err() { return Err(error); },
                    },
                    result = &mut probe => {
                        if result.is_err() && !self.health.read().await.reachable {
                            return peer.await;
                        }
                    }
                }
            }
        } else if stale {
            let _ = self.refresh_health().await;
        }
        let health = self.health.read().await.clone();
        let target = Url::parse(&config.direct_url())?;
        if health.ready && health.mode == "direct" {
            let connected = tokio::time::timeout(
                Duration::from_secs(3),
                TcpStream::connect((
                    target.host_str().context("后端主机缺失")?,
                    target.port_or_known_default().context("后端端口缺失")?,
                )),
            )
            .await;
            if let Ok(Ok(stream)) = connected {
                return Ok((Box::new(stream), "direct".into(), None));
            }
            let mut current = self.health.write().await;
            record_direct_probe_failure(
                &mut current,
                false,
                if connected.is_err() {
                    "直连连接超时"
                } else {
                    "直连连接失败"
                }
                .into(),
            );
        } else if health.reachable && !health.ready {
            bail!(
                "{}",
                health.error.unwrap_or_else(|| "内网服务尚未就绪".into())
            );
        }
        ensure!(
            target.scheme() == "https",
            "外网节点连接需要 HTTPS 服务地址，以验证服务身份"
        );
        self.connect_peer(relay.context("当前地址没有可用的中转配置")?).await
    }

    pub async fn fallback_after_timeout(&self, expected: &Config) -> Result<(Tunnel, String, Option<String>)> {
        let _setup = self.transition.read().await;
        ensure!(expected.enabled && *self.config.read().await == *expected, "网络设置已变更");
        let relay = expected.relay_config().context("当前地址没有可用的中转配置")?;
        {
            let mut health = self.health.write().await;
            if health.mode == "direct" {
                record_direct_probe_failure(&mut health, false, "直连握手超时".into());
            }
        }
        self.connect_peer(relay).await
    }

    pub async fn note_peer_timeout(&self, peer: &str) {
        // A stale pooled connection does not prove a fresh dial will fail.
        // Lower its priority without blocking a sole available node.
        let session = {
            let mut selector = self.peer_selector.lock().await;
            let Some(stats) = selector.peers.get_mut(peer) else { return };
            let now = Instant::now();
            if stats.available(now) { stats.backoff_until = Some(now); }
            stats.session.clone()
        };
        // A silent UDP peer may not have reported a QUIC close yet.
        session.connection.lock().await.take();
        let mut directory = self.discovered.lock().await;
        if !directory.nodes.iter().any(|n| n.endpoint_id != peer.strip_prefix("relay:").unwrap_or(peer) && n.expires_at > discovery::now_ms()) {
            directory.updated = None;
        }
    }

    async fn candidates(&self, config: &Config, force: bool) -> Result<(Vec<discovery::Node>, bool)> {
        // The transition guard scopes this cache to one configuration.
        // Keep at most one lookup in flight. A new list can be fetched while
        // the existing authenticated route is serving the current request.
        let mut cache = self.discovered.lock().await;
        let now = discovery::now_ms();
        let fresh = cache.updated.is_some_and(|at| at.elapsed() < Duration::from_secs(30))
            && cache.nodes.iter().any(|node| node.expires_at > now);
        let cooldown = match cache.failures {
            0 if cache.nodes.is_empty() => 5,
            0 => 2,
            failures => (5u64 << (failures - 1).min(3)).min(30),
        };
        let recent = cache.attempted.is_some_and(|at| at.elapsed() < Duration::from_secs(cooldown));
        if cache.pending.is_none() && !recent && (force || !fresh) {
            let client = self.client.clone();
            let config = config.clone();
            cache.attempted = Some(Instant::now());
            let identity = self.key.clone();
            cache.pending = Some(tokio::spawn(async move {
                discovery::lookup(&client, &config, &identity).await
            }));
        }
        let can_continue = !cache.nodes.is_empty()
            && cache.updated.is_some_and(|at| at.elapsed() < Duration::from_secs(90));
        let mut refreshed = false;
        if let Some(task) = cache.pending.as_mut()
            && (force || !can_continue || task.is_finished())
        {
            // Await by reference: cancellation must not detach the lookup.
            let result = task.await;
            cache.pending = None;
            refreshed = true;
            match result? {
                Ok(nodes) => {
                    cache.nodes = nodes;
                    cache.updated = cache.attempted;
                    cache.failures = 0;
                }
                Err(error) => {
                    cache.failures = cache.failures.saturating_add(1);
                    if !can_continue { return Err(error); }
                }
            }
        }
        let now = discovery::now_ms();
        // Expired records can only select an already established connection.
        // PeerSession::connection revalidates the lease before every dial.
        let grace = (cache.failures > 0 || cache.pending.is_some())
            && cache.updated.is_some_and(|at| at.elapsed() < Duration::from_secs(90));
        let nodes = cache.nodes.iter().filter(|node| node.expires_at > now || grace)
            .cloned().collect();
        Ok((nodes, refreshed))
    }

    async fn connect_peer(&self, config: &Config) -> Result<(Tunnel, String, Option<String>)> {
        let (nodes, refreshed) = self.candidates(config, false).await?;
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut attempted = HashSet::new();
        let mut result = self.try_peers(config, nodes, &mut attempted, deadline).await;
        if result.is_err() && !refreshed && !attempted.is_empty() && Instant::now() < deadline {
            if let Ok((fresh, _)) = self.candidates(config, true).await {
                if fresh.iter().any(|n| !attempted.contains(&n.endpoint_id)
                    && !attempted.contains(&format!("relay:{}",n.endpoint_id))) {
                    result = self.try_peers(config, fresh, &mut attempted, deadline).await;
                }
            }
        }
        if result.is_err() && config.discovery_url.as_deref() == Some(discovery::RELAY) {
            let phone = discovery::phone_tunnel(&self.client, config, &self.key);
            match tokio::time::timeout(Duration::from_secs(3), phone).await {
                Ok(Ok(stream)) => {
                    self.mark_peer("phone").await;
                    return Ok((Box::new(stream), "peer".into(), Some("phone".into())));
                }
                Ok(Err(err)) => result = Err(err),
                Err(_) => result = Err(anyhow::anyhow!("手机中转连接超时")),
            }
        }
        if let Err(error) = &result {
            let mut current = self.health.write().await;
            current.ready = false;
            current.mode = "disconnected".into();
            current.error = Some(error.to_string());
        }
        result
    }

    async fn mark_peer(&self, id: &str) {
        let mut current = self.health.write().await;
        current.ready = true;
        current.checked = Some(Instant::now());
        current.mode = "peer".into();
        current.peer_id = Some(id.to_owned());
        current.error = None;
    }

    async fn try_peers(&self, config: &Config, nodes: Vec<discovery::Node>,
        attempted: &mut HashSet<String>, deadline: Instant,
    ) -> Result<(Tunnel, String, Option<String>)> {
        // Keep latency, failure backoff and QUIC connections independent per path.
        let mut lan = Vec::new();
        let mut relay = Vec::new();
        for mut node in nodes.into_iter().filter(|n| n.endpoint_id != self.device_id()) {
            if node.relay_url.is_some() {
                let mut remote = node.clone();
                remote.direct_addresses.clear();
                relay.push((format!("relay:{}",node.endpoint_id),remote));
            }
            node.relay_url = None;
            if !node.direct_addresses.is_empty() {
                lan.push((node.endpoint_id.clone(),node));
            }
        }
        #[cfg(debug_assertions)]
        if std::env::var_os("RIGHTDATA_TEST_RELAY_ONLY").is_some() { lan.clear(); }
        {
            let mut selector = self.peer_selector.lock().await;
            let ids = lan.iter().chain(&relay).map(|(id,_)| id.clone()).collect::<Vec<_>>();
            selector.sync_candidates(&ids);
            selector.checked_local = Some(Instant::now());
            for (id,node) in lan.iter().chain(&relay) {
                if let Some(stats) = selector.peers.get_mut(id) { stats.update_load(node.load.as_ref()); }
            }
        }
        let local_deadline = if relay.is_empty() { deadline } else {
            deadline.min(Instant::now() + Duration::from_millis(1350))
        };
        let local = self.dial_group(config, lan, attempted, local_deadline, self.endpoint().await?).await;
        if local.is_ok() || relay.is_empty() { return local; }
        self.enable_relay().await?;
        let endpoint = self.relay_endpoint.read().await.clone().context("中转端点未启动")?;
        self.dial_group(config, relay, attempted, deadline, endpoint).await
    }

    async fn dial_group(&self, config: &Config, group: Vec<(String,discovery::Node)>,
        attempted: &mut HashSet<String>, peer_deadline: Instant, endpoint: Endpoint,
    ) -> Result<(Tunnel, String, Option<String>)> {
        let key = config.address_key();
        let candidate_ids = group.iter().map(|(id,_)|id.clone()).collect::<Vec<_>>();
        let candidates = group.into_iter().collect::<HashMap<_,_>>();
        let mut last_error = "没有可用的内网节点".to_string();
        for index in 0..candidate_ids.len().min(PEER_ATTEMPT_LIMIT) {
            let remaining = peer_deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                last_error = "节点连接超时".into();
                break;
            }
            let choice = {
                let mut selector = self.peer_selector.lock().await;
                let now = Instant::now();
                selector.reserve_best(&candidate_ids, attempted, now)
            };
            let Some((peer_id, load)) = choice else {
                if attempted.is_empty() && !candidate_ids.is_empty() {
                    last_error = "可用节点暂处于失败退避".into();
                }
                break;
            };
            attempted.insert(peer_id.clone());
            let Some(node) = candidates.get(&peer_id).cloned() else {
                drop(load);
                continue;
            };
            // Saturation is local backpressure, not evidence of a dead peer.
            let slot = tokio::time::timeout(remaining, load.session.slots.clone().acquire_owned())
                .await.context("等待中转隧道空位超时")??;
            let remaining = peer_deadline.saturating_duration_since(Instant::now());
            ensure!(!remaining.is_zero(), "等待中转隧道空位超时");
            let started = Instant::now();
            let existing_only = node.expires_at <= discovery::now_ms();
            let attempt_endpoint = endpoint.clone();
            let key = key.clone();

            let choices = candidate_ids.len().min(PEER_ATTEMPT_LIMIT) - index - 1;
            let budget = remaining.saturating_sub(Duration::from_millis(1600 * choices as u64)).max(remaining / (choices as u32 + 1));
            let dial = tokio::time::timeout(budget.min(Duration::from_secs(4)), async move {
                let connection = load.session.connection(&attempt_endpoint, &node, existing_only).await?;
                let (mut send, mut receive) = connection.open_bi().await?;
                write_frame(&mut send, &json!({"v":1,"op":"backend-api-tls","addressKey":key,"targetAlias":"backend"})).await?;
                let reply: Value = read_frame(&mut receive).await?;
                ensure!(reply.get("ok").and_then(Value::as_bool) == Some(true), "节点拒绝后端隧道");
                let (caller, mut pump) = tokio::io::duplex(256 * 1024);
                tokio::spawn(async move {
                    let _slot = slot;
                    let _load = load;
                    let (mut local_read, mut local_write) = tokio::io::split(&mut pump);
                    let _ = relay_with_idle_timeout(&mut local_read, &mut send, &mut receive, &mut local_write, PEER_IDLE_TIMEOUT, None).await;
                    // Wait for the peer to acknowledge FIN before dropping the last
                    // connection handle. Otherwise completed transfers can appear reset.
                    let _ = tokio::time::timeout(Duration::from_secs(3), send.stopped()).await;
                    drop(connection);
                });
                Ok::<_, anyhow::Error>(caller)
            });
            // Recheck membership only if a public dial stalls. A cleanly
            // disconnected group should not consume every per-node timeout.
            tokio::pin!(dial);
            let connected = tokio::select! {
                result = &mut dial => result,
                _ = tokio::time::sleep(Duration::from_millis(900)), if peer_id.starts_with("relay:") => {
                    let refresh = self.candidates(config, true);
                    tokio::select! {
                        result = &mut dial => result,
                        update = refresh => {
                            if let Ok((live,_)) = update {
                                if !live.iter().any(|n| n.relay_url.is_some()) {
                                    bail!("可用中转节点已下线");
                                }
                                if !live.iter().any(|n| Some(n.endpoint_id.as_str()) == peer_id.strip_prefix("relay:")) {
                                    continue;
                                }
                            }
                            dial.await
                        }
                    }
                }
            };
            match connected {
                Ok(Ok(tunnel)) => {
                    self.peer_selector
                        .lock()
                        .await
                        .record_success(&peer_id, started.elapsed());
                    self.mark_peer(&peer_id).await;
                    return Ok((Box::new(tunnel), "peer".into(), Some(peer_id)));
                }
                Ok(Err(error)) => {
                    self.peer_selector
                        .lock()
                        .await
                        .record_failure(&peer_id, Instant::now());
                    last_error = error.to_string();
                }
                Err(_) => {
                    self.peer_selector
                        .lock()
                        .await
                        .record_failure(&peer_id, Instant::now());
                    last_error = "节点连接超时".into();
                }
            }
        }
        bail!("{last_error}")
    }
    async fn accept_peers(self: Arc<Self>, endpoint: Endpoint) {
        while let Some(incoming) = endpoint.accept().await {
            let Ok(connection_slot) = self.peer_connections.clone().try_acquire_owned() else {
                drop(incoming);
                continue;
            };
            let service = self.clone();
            tokio::spawn(async move {
                let _connection_slot = connection_slot;
                let Ok(Ok(connection)) =
                    tokio::time::timeout(Duration::from_secs(10), incoming).await
                else {
                    return;
                };
                let peer_id = connection.remote_id().to_string();
                // The Iroh identity is a transport identity and abuse-control key. It does not
                // replace the backend's business authentication, which remains end-to-end TLS.
                let connection_limit = limiter_for(
                    &service.peer_connection_limits,
                    &peer_id,
                    PEER_CONNECTIONS_PER_DEVICE,
                )
                .await;
                let Ok(_peer_connection_slot) = connection_limit.try_acquire_owned() else {
                    return;
                };
                let active_streams = Arc::new(AtomicUsize::new(0));
                loop {
                    let accepted =
                        tokio::time::timeout(PEER_IDLE_TIMEOUT, connection.accept_bi()).await;
                    let (mut send, mut receive) = match accepted {
                        Ok(Ok(stream)) => stream,
                        Ok(Err(_)) => break,
                        Err(_) if active_streams.load(Ordering::Relaxed) == 0 => break,
                        Err(_) => continue,
                    };
                    let peer_limit = limiter_for(
                        &service.peer_stream_limits,
                        &peer_id,
                        tunnel_capacity(),
                    )
                    .await;
                    // FIN can arrive after the next stream opens. Wait here, before
                    // spawning, so each connection has at most one queued stream.
                    let permits = tokio::time::timeout(Duration::from_secs(2), async {
                        let peer = peer_limit.acquire_owned().await?;
                        let global = service.peer_slots.clone().acquire_owned().await?;
                        Ok::<_, tokio::sync::AcquireError>((peer, global))
                    }).await;
                    let Ok(Ok((peer_slot, global_slot))) = permits else {
                        let _ = send.reset(1u32.into());
                        continue;
                    };
                    let service = service.clone();
                    let peer_id = peer_id.clone();
                    let active_stream = ActiveStream::new(active_streams.clone());
                    tokio::spawn(async move {
                        let _peer_slot = peer_slot;
                        let _global_slot = global_slot;
                        let _active = active_stream;
                        let started = Instant::now();
                        let setup = tokio::time::timeout(Duration::from_secs(8), async {
                            let _setup = service.transition.read().await;
                            let request: Value = read_frame(&mut receive).await?;
                            ensure!(
                                request.get("v").and_then(Value::as_u64) == Some(1)
                                    && request.get("op").and_then(Value::as_str)
                                        == Some("backend-api-tls")
                                    && request.get("targetAlias").and_then(Value::as_str)
                                        == Some("backend"),
                                "非法隧道请求"
                            );
                            let config = service.config.read().await.clone();
                            ensure!(request.get("addressKey").and_then(Value::as_str) == Some(config.address_key().as_str()), "服务地址不匹配");
                            service.refresh_health().await?;
                            let backend = Url::parse(&config.direct_url())?;
                            ensure!(
                                backend.scheme() == "https",
                                "节点仅转发端到端 TLS 连接"
                            );
                            let socket = TcpStream::connect((
                                backend.host_str().context("后端主机缺失")?,
                                backend.port_or_known_default().context("后端端口缺失")?,
                            ))
                            .await?;
                            Ok::<_, anyhow::Error>(socket)
                        })
                        .await;
                        let Ok(Ok(mut socket)) = setup else {
                            let _ = write_frame(&mut send, &json!({"v":1,"ok":false,"error":{"code":"tunnel_rejected","message":"节点后端不可用或服务地址不匹配"}})).await;
                            let _ = send.finish();
                            return;
                        };
                        if write_frame(&mut send, &json!({"v":1,"ok":true}))
                            .await
                            .is_err()
                        {
                            return;
                        }
                        // The only valid first record on a forwarded connection is a
                        // TLS handshake. Never send arbitrary plaintext to the configured service.
                        let mut prefix = [0u8; 6];
                        if !matches!(tokio::time::timeout(Duration::from_secs(8), receive.read_exact(&mut prefix)).await, Ok(Ok(_)))
                            || !valid_client_hello(&prefix)
                            || socket.write_all(&prefix).await.is_err() {
                            return;
                        }
                        let (mut tcp_read, mut tcp_write) = socket.split();
                        let (result, bytes) = relay_with_idle_timeout(
                            &mut receive,
                            &mut tcp_write,
                            &mut tcp_read,
                            &mut send,
                            PEER_IDLE_TIMEOUT,
                            Some(&service.transferred),
                        )
                        .await;
                        drop(_peer_slot);
                        drop(_global_slot);
                        let mut bytes = bytes;
                        bytes[0] += prefix.len() as u64;
                        service
                            .record_forward(&peer_id, result.is_ok(), started.elapsed(), bytes)
                            .await;
                    });
                }
            });
        }
    }
    async fn record_forward(&self, peer_id: &str, succeeded: bool, elapsed: Duration, bytes: [u64; 2]) {
        if bytes == [0, 0] {
            return;
        }
        let record = json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "createdAt": chrono::Utc::now().to_rfc3339(),
            "action": FORWARD_ACTION,
            "target": "backend",
            "outcome": if succeeded { "success" } else { "failed" },
            "durationMs": elapsed.as_millis(),
            "mode": "peer",
            "peerId": peer_id,
            "bytesSent": bytes[0],
            "bytesReceived": bytes[1],
        });
        let mut logs = self.logs.lock().await;
        logs.push_back(record);
        while logs.len() > LOG_LIMIT {
            logs.pop_front();
        }
        self.mark_logs_dirty();
    }
    fn mark_logs_dirty(&self) {
        if !self.logs_dirty.swap(true, Ordering::AcqRel) {
            self.log_changes.send_replace(());
        }
    }
    async fn flush_logs(&self) {
        let _flush = self.log_flush_lock.lock().await;
        if !self.logs_dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        let logs = self.logs.lock().await;
        let mut bytes = Vec::new();
        for item in logs.iter() {
            if let Ok(mut line) = serde_json::to_vec(item) {
                bytes.append(&mut line);
                bytes.push(b'\n');
            }
        }
        drop(logs);
        if write_atomic(&self.root.join("network.jsonl"), &bytes)
            .await
            .is_err()
        {
            self.mark_logs_dirty();
        }
    }
    pub async fn logs(&self, limit: usize, offset: usize) -> Value {
        let logs = self.logs.lock().await;
        let items: Vec<_> = logs
            .iter()
            .rev()
            .filter(|item| item.get("action").and_then(Value::as_str) == Some(FORWARD_ACTION))
            .skip(offset)
            .take(limit.min(100))
            .collect();
        json!({"items": items})
    }
    async fn unregister(&self) {
        if self.registration.lock().await.take().is_some() {
            self.transferred.store(0, Ordering::Relaxed);
            let config = self.config.read().await.clone();
            let _ = discovery::unregister(self, &config).await;
        }
    }
    pub async fn shutdown(&self) {
        let _guard = self.transition.write().await;
        self.unregister().await;
        if let Some(relay) = self.relay_endpoint.write().await.take() { relay.close().await; }
        if let Some(endpoint) = self.endpoint.write().await.take() {
            endpoint.close().await;
        }
        self.flush_logs().await;
    }
}


#[cfg(windows)]
async fn replace_atomic(temp: &Path, destination: &Path) -> std::io::Result<()> {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt};
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    let temp = wide(temp.as_os_str());
    let destination = wide(destination.as_os_str());
    if unsafe {
        MoveFileExW(
            temp.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
async fn replace_atomic(temp: &Path, destination: &Path) -> std::io::Result<()> {
    tokio::fs::rename(temp, destination).await
}

pub async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut output = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .await?;
    if let Err(error) = output.write_all(bytes).await {
        drop(output);
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(error.into());
    }
    if let Err(error) = output.sync_all().await {
        drop(output);
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(error.into());
    }
    drop(output);
    let result = replace_atomic(&temp, path).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
    }
    result.context("无法保存本机网络状态")
}

pub async fn maintain(service: Arc<Network>) {
    let mut changes = service.config_changes.subscribe();
    loop {
        let (started, delay) = {
            let _guard = service.transition.read().await;
            changes.borrow_and_update();
            (tokio::time::Instant::now(), maintain_node(&service).await)
        };
        if let Some(delay) = delay {
            tokio::select! {
                _ = tokio::time::sleep_until(started + delay) => {},
                _ = changes.changed() => {},
            }
        } else {
            let _ = changes.changed().await;
        }
    }
}

// The maintenance worker holds the transition read lock throughout this check.
async fn maintain_node(service: &Network) -> Option<Duration> {
    let config = service.config.read().await.clone();
    if !config.enabled { return None; }
    let recent = {
        let health = service.health.read().await;
        health.ready && health.mode == "direct" && health.error.is_none()
            && health.direct_validated.is_some_and(|at| at.elapsed() < Duration::from_secs(5))
    };
    if !recent && service.refresh_health().await.is_err() {
        service.unregister().await;
        return Some(MAINTENANCE_RETRY_INTERVAL);
    }
    if !config.server_url.starts_with("https://") { return None; }
    config.discovery_url.as_ref()?;
    // Negotiate load reporting in the existing registration response. An
    // older directory rejects unknown fields, so the first PUT stays minimal.
    let last = *service.registration.lock().await;
    let bytes = service.transferred.load(Ordering::Relaxed);
    let load = last.filter(|(_, supported)| *supported).map(|(at, _)| discovery::Load {
        active: (PEER_TUNNEL_LIMIT - service.peer_slots.available_permits()) as u16,
        capacity: PEER_TUNNEL_LIMIT as u16,
        kib_per_sec: (bytes as f64 / 1024.0 / at.elapsed().as_secs_f64().max(1.0)) as u32,
    });
    let sampled = Instant::now();
    let Ok(supported) = discovery::register(service, &config, load).await else {
        if let Some((_, supported)) = service.registration.lock().await.as_mut() {
            *supported = false;
        }
        return Some(MAINTENANCE_RETRY_INTERVAL);
    };
    service.transferred.fetch_sub(bytes, Ordering::Relaxed);
    *service.registration.lock().await = Some((sampled, supported));
    #[cfg(windows)]
    {
        let preference = *service.startup_preference.read().await;
        let actual = *service.auto_start.read().await;
        if should_default_enable_autostart(preference, actual)
            && crate::windows_service::set_auto_start(true).is_ok()
        {
            *service.auto_start.write().await = true;
        }
    }
    #[cfg(target_os = "macos")]
    {
        let preference = *service.startup_preference.read().await;
        let actual = *service.auto_start.read().await;
        if should_default_enable_autostart(preference, actual)
            && crate::launch_agent::set_auto_start(&service.root, true).is_ok()
            && write_atomic(
                &service.root.join("startup.json"),
                &startup_preference_bytes(true).unwrap_or_default(),
            )
            .await
            .is_ok()
        {
            *service.startup_preference.write().await = Some(true);
            *service.auto_start.write().await = true;
        }
    }
    Some(DISCOVERY_RENEWAL_INTERVAL)
}

fn should_refresh_health_on_demand(health: &Health) -> bool {
    if health.error.is_some() || !health.ready {
        return health
            .checked
            .is_none_or(|at| at.elapsed() >= FAILED_PROBE_RETRY);
    }
    match (health.ready, health.checked) {
        (_, None) => true,
        (true, Some(checked)) => checked.elapsed() > ON_DEMAND_HEALTH_MAX_AGE,
        (false, Some(checked)) => checked.elapsed() >= FAILED_PROBE_RETRY,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_uses_only_the_normalized_origin() {
        let key = |url: &str| {
            let mut c = Config { server_url: url.into(), ..Config::default() };
            c.validate().unwrap();
            c.address_key()
        };
        assert_eq!(key("https://EXAMPLE.org:443/"), key("https://example.org"));
        assert_ne!(key("http://example.org"), key("https://example.org"));
        assert_ne!(key("https://example.org:8003"), key("https://example.org:8004"));
        assert_ne!(key("https://a.example.org"), key("https://b.example.org"));
    }

    #[test]
    fn peer_requires_tls_and_disallows_third_party_relays() {
        assert!(!valid_client_hello(b"GET /a"));
        assert!(valid_client_hello(&[22, 3, 1, 2, 0, 1]));
        let mut config = Config { allow_public_relay: true, ..Config::default() };
        config.validate().unwrap();
        assert!(!config.allow_public_relay);
    }

    #[tokio::test]
    async fn log_worker_retries_a_failed_batch_without_another_event() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/runtime")
            .join(format!("network-log-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let config = Config { enabled: false, ..Config::default() };
        write_atomic(&root.join("network.json"), &serde_json::to_vec(&config).unwrap()).await.unwrap();
        let service = Network::open(root.clone()).await.unwrap();
        let path = root.join("network.jsonl");
        // Block the atomic replacement for the first batch.
        tokio::fs::create_dir(&path).await.unwrap();
        service.record_forward("first", true, Duration::ZERO, [4, 8]).await;
        service.logs.lock().await.push_back(json!({"action": "tunnel"}));
        service.record_forward("second", false, Duration::ZERO, [6, 0]).await;
        service.record_forward("empty", true, Duration::ZERO, [0, 0]).await;
        assert_eq!(service.logs(1, 0).await["items"][0]["peerId"], "second");
        assert_eq!(service.logs(1, 1).await["items"][0]["peerId"], "first");
        assert_eq!(service.logs(1, 2).await["items"], json!([]));
        tokio::time::sleep(Duration::from_secs(3)).await;
        tokio::fs::remove_dir(&path).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(batch) = tokio::fs::read_to_string(&path).await {
                    assert_eq!(batch.lines().count(), 3);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.unwrap();
        service.shutdown().await;
        drop(service);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn failed_probe_does_not_block_or_replay_a_business_write() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let writes = Arc::new(AtomicUsize::new(0));
        let observed_writes = writes.clone();
        let server = tokio::spawn(async move {
            for index in 0..3 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                    let count = stream.read(&mut buffer).await.unwrap();
                    assert!(count > 0);
                    request.extend_from_slice(&buffer[..count]);
                }
                let request = String::from_utf8(request).unwrap();
                let (status, body) = if index == 0 {
                    assert!(request.starts_with("GET /api/probe "));
                    (
                        "200 OK",
                        r#"{"service":"RightData","ready":true,"apiVersion":"1"}"#,
                    )
                } else if index == 1 {
                    assert!(request.starts_with("GET /api/probe "));
                    ("503 Service Unavailable", "")
                } else {
                    assert!(request.starts_with("PUT /api/v1/configs/test "));
                    observed_writes.fetch_add(1, Ordering::Relaxed);
                    ("200 OK", r#"{"code":"ok"}"#)
                };
                stream.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            }
        });
        let runtime = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/runtime");
        tokio::fs::create_dir_all(&runtime).await.unwrap();
        let runtime = runtime.canonicalize().unwrap();
        let root = runtime.join(format!("network-health-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&root).await.unwrap();
        let config = Config {
            server_url: format!("http://{address}"),
            discovery_url: None,
            allow_public_relay: false,
            enabled: true,
            published_addresses: None,
        };
        write_atomic(
            &root.join("network.json"),
            &serde_json::to_vec(&config).unwrap(),
        )
        .await
        .unwrap();
        let service = Network::open(root.clone()).await.unwrap();
        let migrated = tokio::fs::read(root.join("network.json")).await.unwrap();
        assert!(!String::from_utf8_lossy(&migrated).contains("http://"));
        assert_eq!(crate::connection_address::decode_document::<Config>(&migrated).unwrap(), config);
        assert_eq!(maintain_node(&service).await, None);
        assert_eq!(maintain_node(&service).await, None);
        assert!(service.refresh_health().await.is_err());
        let (mut tunnel, mode, _) = service.connect_backend(&config).await.unwrap();
        assert_eq!(mode, "direct");
        tunnel.write_all(b"PUT /api/v1/configs/test HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
        let mut response = String::new();
        tokio::time::timeout(Duration::from_secs(5), tunnel.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert!(response.starts_with("HTTP/1.1 200"));
        server.await.unwrap();
        assert_eq!(writes.load(Ordering::Relaxed), 1);
        assert_eq!(service.logs(10, 0).await["items"], json!([]));
        assert!(service.logs.lock().await.is_empty());
        service.shutdown().await;
        drop(service);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[test]
    fn transient_probe_failure_preserves_recent_route_but_identity_errors_do_not() {
        let mut health = Health::default();
        record_direct_probe_success(&mut health);
        record_transient_probe_failure(&mut health, true, "HTTP 503".into());
        assert!(health.ready);
        assert_eq!(health.mode, "direct");
        health.checked = Some(Instant::now() - FAILED_PROBE_RETRY);
        assert!(should_refresh_health_on_demand(&health));
        health.direct_validated =
            Some(Instant::now() - DIRECT_PROBE_GRACE - Duration::from_secs(1));
        record_transient_probe_failure(&mut health, false, "timeout".into());
        assert!(!health.ready);
        record_direct_probe_success(&mut health);
        record_direct_probe_failure(&mut health, true, "wrong service".into());
        assert!(!health.ready);
        assert!(health.direct_validated.is_none());
        health.checked = Some(Instant::now() - FAILED_PROBE_RETRY);
        assert!(should_refresh_health_on_demand(&health));
    }

    #[test]
    fn first_run_defaults_include_public_discovery() {
        let config = Config::default();
        assert_eq!(
            config.discovery_url.as_deref(),
            Some(crate::build_defaults::DISCOVERY_URL)
        );
    }

    #[test]
    fn on_demand_refresh_checks_only_stale_or_failed_routes() {
        assert!(should_refresh_health_on_demand(&Health::default()));
        let healthy = Health {
            ready: true,
            checked: Some(Instant::now()),
            ..Health::default()
        };
        assert!(!should_refresh_health_on_demand(&healthy));
        assert!(should_refresh_health_on_demand(&Health {
            ready: true,
            checked: Some(Instant::now() - ON_DEMAND_HEALTH_MAX_AGE - Duration::from_millis(1)),
            ..Health::default()
        }));
        assert!(!should_refresh_health_on_demand(&Health {
            ready: false,
            checked: Some(Instant::now()),
            error: Some("unreachable".into()),
            ..Health::default()
        }));
    }

    #[test]
    fn rejects_credential_and_path_targets() {
        for value in [
            "http://user:pass@localhost",
            "http://localhost/private",
            "file:///tmp/a",
            "http://localhost?target=evil",
        ] {
            assert!(validate_url(value, false).is_err());
        }
        assert!(validate_url("https://service.internal:8443", false).is_ok());
        assert!(validate_url("http://example.com", true).is_err());
        assert!(validate_url("http://127.0.0.1:18040", true).is_ok());
    }


    #[test]
    fn startup_default_enables_only_before_user_choice() {
        assert!(should_default_enable_autostart(None, false));
        assert!(!should_default_enable_autostart(None, true));
        assert!(!should_default_enable_autostart(Some(true), false));
    }

    #[test]
    fn explicit_startup_disable_blocks_default_enable() {
        assert!(!should_default_enable_autostart(Some(false), false));
        assert!(!should_default_enable_autostart(Some(false), true));
    }

    #[test]
    fn startup_preference_round_trips_across_restart() {
        for expected in [false, true] {
            let persisted = startup_preference_bytes(expected).unwrap();
            assert_eq!(parse_startup_preference(&persisted).unwrap(), expected);
        }
        let incompatible = br#"{"version":2,"autoStart":false}"#;
        assert!(parse_startup_preference(incompatible).is_err());
    }

    #[test]
    fn peer_selector_prefers_low_latency_then_spreads_inflight_load() {
        let mut selector = PeerSelector::default();
        let ids = vec!["fast".to_string(), "slow".to_string()];
        selector.sync_candidates(&ids);
        selector.record_success("fast", Duration::from_millis(40));
        selector.record_success("slow", Duration::from_millis(180));
        let now = Instant::now();

        let (first_id, first_load) = selector
            .reserve_best(&ids, &HashSet::new(), now)
            .expect("first peer");
        assert_eq!(first_id, "fast");

        let (second_id, second_load) = selector
            .reserve_best(&ids, &HashSet::new(), now)
            .expect("second peer");
        assert_eq!(second_id, "slow");

        drop(first_load);
        drop(second_load);
        assert_eq!(selector.peers["fast"].inflight.load(Ordering::Relaxed), 0);
        assert_eq!(selector.peers["slow"].inflight.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn advertised_load_diverts_traffic_until_the_next_sample() {
        let mut selector = PeerSelector::default();
        let ids = vec!["fast".to_owned(), "slow".to_owned()];
        selector.sync_candidates(&ids);
        selector.record_success("fast", Duration::from_millis(15));
        selector.record_success("slow", Duration::from_millis(100));
        let choose = |selector: &mut PeerSelector| {
            selector.reserve_best(&ids, &HashSet::new(), Instant::now()).unwrap().0
        };
        assert_eq!(choose(&mut selector), "fast");
        let busy = discovery::Load { active: 42, capacity: 48, kib_per_sec: 4096 };
        selector.peers.get_mut("fast").unwrap().update_load(Some(&busy));
        assert_eq!(choose(&mut selector), "slow");
        selector.peers.get_mut("fast").unwrap().update_load(None);
        assert_eq!(choose(&mut selector), "fast");
    }

    #[test]
    fn failed_peer_recovers_after_bounded_backoff() {
        let mut selector = PeerSelector::default();
        let ids = vec!["recovered".to_string(), "healthy".to_string()];
        selector.sync_candidates(&ids);
        selector.record_success("recovered", Duration::from_millis(20));
        selector.record_success("healthy", Duration::from_millis(160));
        let failed_at = Instant::now();
        selector.record_failure("recovered", failed_at);

        let (during_backoff, during_load) = selector
            .reserve_best(&ids, &HashSet::new(), failed_at)
            .expect("healthy peer during backoff");
        assert_eq!(during_backoff, "healthy");
        drop(during_load);

        let retry_at = failed_at + Duration::from_millis(PEER_BACKOFF_BASE_MS + 1);
        let (preferred, load) = selector.reserve_best(&ids, &HashSet::new(), retry_at).unwrap();
        assert_eq!(preferred, "healthy");
        drop(load);
        let (after_backoff, recovered_load) = selector
            .reserve_best(&ids, &HashSet::from(["healthy".to_owned()]), retry_at)
            .expect("recovered peer after backoff");
        assert_eq!(after_backoff, "recovered");
        selector.record_success("recovered", Duration::from_millis(30));
        assert_eq!(selector.peers["recovered"].consecutive_failures, 0);
        assert!(selector.peers["recovered"].backoff_until.is_none());
        drop(recovered_load);
    }

    #[test]
    fn peer_mode_survives_probe_failure_and_requires_two_direct_successes() {
        let mut health = Health {
            ready: true,
            reachable: false,
            mode: "peer".into(),
            peer_id: Some("peer-a".into()),
            ..Health::default()
        };

        record_direct_probe_success(&mut health);
        assert!(health.ready);
        assert_eq!(health.mode, "peer");
        assert_eq!(health.direct_successes, 1);

        record_direct_probe_failure(&mut health, false, "direct unavailable".into());
        assert!(health.ready);
        assert_eq!(health.mode, "peer");
        assert_eq!(health.peer_id.as_deref(), Some("peer-a"));
        assert_eq!(health.direct_successes, 0);

        record_direct_probe_success(&mut health);
        assert_eq!(health.mode, "peer");
        assert_eq!(health.direct_successes, 1);
        record_direct_probe_success(&mut health);
        assert!(health.ready);
        assert_eq!(health.mode, "direct");
        assert!(health.peer_id.is_none());
        assert_eq!(health.direct_successes, 0);
    }

    #[tokio::test]
    async fn per_peer_limits_are_isolated_and_release_capacity() {
        let limits = Mutex::new(HashMap::new());
        let first_peer = limiter_for(&limits, "peer-a", 2).await;
        let first = first_peer.clone().try_acquire_owned().unwrap();
        let second = first_peer.clone().try_acquire_owned().unwrap();
        assert!(first_peer.clone().try_acquire_owned().is_err());

        let other_peer = limiter_for(&limits, "peer-b", 2).await;
        assert!(other_peer.try_acquire_owned().is_ok());
        drop(first);
        assert!(first_peer.clone().try_acquire_owned().is_ok());
        drop(second);
    }

    #[tokio::test]
    async fn idle_peer_relay_is_terminated() {
        let (mut upstream, _upstream_peer) = tokio::io::duplex(16);
        let mut downstream = &b"reply"[..];
        let mut upstream_sink = tokio::io::sink();
        let mut downstream_sink = tokio::io::sink();
        let (result, bytes) = relay_with_idle_timeout(
            &mut upstream,
            &mut upstream_sink,
            &mut downstream,
            &mut downstream_sink,
            Duration::from_millis(20),
            None,
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("空闲超时"));
        assert_eq!(bytes, [0, 5]);
    }
}

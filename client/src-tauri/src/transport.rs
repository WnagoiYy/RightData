use crate::client_events::ClientEventBinding;
use crate::error::{ErrorKind, Result, TransportError};
use crate::models::*;
use crate::network_service::{self, ServiceConfig, ServiceStatus};
use crate::storage::{Storage, StoredSession};
use futures_util::StreamExt;
use reqwest::{Method, Response, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, OnceCell};
use zeroize::Zeroize;

const EXPECTED_SERVICE: &str = "RightData";
const SUPPORTED_API_VERSION: &str = "1";
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MAX_TIMEOUT_MS: u64 = 15 * 60 * 1_000;
const MAX_API_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_AUTH_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug)]
struct RuntimeState {
    login_generation: u64,
    login_navigation: Option<ApiResponse>,
    settings: ConnectionSettings,
    connection: ConnectionStatus,
    session: Option<StoredSession>,
}

pub struct AppState {
    client: reqwest::Client,
    storage: Storage,
    settings_explicit: AtomicBool,
    network_service_initialized: OnceCell<()>,
    inner: Mutex<RuntimeState>,
    navigation_lock: Mutex<()>,
    probe_lock: Mutex<()>,
    refresh_lock: Mutex<()>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<T> {
    code: String,
    #[serde(default)]
    message: String,
    data: Option<T>,
    request_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionData {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
    user: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginPayload<'a> {
    username: &'a str,
    password: &'a str,
    remember: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshPayload<'a> {
    refresh_token: &'a str,
}

// Only the authenticated loopback service receives HTTP. It validates the
// original origin and API path before negotiating TLS with the server.
pub struct ApiClient {
    inner: reqwest::Client,
    proxied: bool,
}
impl ApiClient {
    pub fn request(&self, method: reqwest::Method, mut url: Url) -> reqwest::RequestBuilder {
        if self.proxied && url.scheme() == "https" {
            let port = url.port_or_known_default();
            url.set_scheme("http").expect("HTTPS is a special URL");
            url.set_port(port).expect("HTTP accepts a port");
            return self.inner.request(method, url).header("X-RightData-TLS", "1");
        }
        self.inner.request(method, url)
    }

    pub fn get(&self, url: Url) -> reqwest::RequestBuilder {
        self.request(reqwest::Method::GET, url)
    }

    pub fn post(&self, url: Url) -> reqwest::RequestBuilder {
        self.request(reqwest::Method::POST, url)
    }
}

impl AppState {
    pub async fn mcp_generation(&self) -> Result<u64> {
        let state = self.inner.lock().await;
        state.session.as_ref().ok_or_else(unauthenticated)?;
        Ok(state.login_generation)
    }

    pub async fn mcp_connection(&self, generation: u64) -> Result<(ApiClient, String, zeroize::Zeroizing<String>)> {
        self.fresh_access().await?;
        let client = self.http_client().await?;
        let state = self.inner.lock().await;
        let session = state.session.as_ref().ok_or_else(unauthenticated)?;
        if state.login_generation != generation || state.settings.server_url != session.server_url {
            return Err(unauthenticated());
        }
        Ok((client, state.settings.server_url.clone(), zeroize::Zeroizing::new(session.access_token.clone())))
    }
    #[cfg(test)]
    pub(crate) async fn set_test_session(&self, session: StoredSession) {
        self.inner.lock().await.session = Some(session);
    }

    pub fn new(root: PathBuf) -> Result<Self> {
        let storage = Storage::new(root)?;
        let settings_were_explicit = storage.has_settings();
        let settings = storage.load_settings()?;
        let session = match storage.load_session() {
            Ok(Some(mut session)) => {
                // Login persistence now remembers only the account name in
                // the WebView. Remove sessions written by older clients so
                // they cannot silently restore a login after an upgrade.
                session.clear_secrets();
                let _ = storage.delete_session();
                None
            }
            Ok(None) => None,
            Err(_) => {
                let _ = storage.delete_session();
                None
            }
        };
        let client = client_builder()?
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .user_agent("RightData-Desktop/0.1")
            .build()
            .map_err(|_| {
                TransportError::new(
                    ErrorKind::Storage,
                    "transport_init_failed",
                    "无法初始化网络层",
                )
            })?;
        Ok(Self {
            client,
            storage,
            settings_explicit: AtomicBool::new(settings_were_explicit),
            network_service_initialized: OnceCell::new(),
            inner: Mutex::new(RuntimeState {
                login_generation: 0,
                login_navigation: None,
                settings,
                connection: ConnectionStatus::default(),
                session,
            }),
            navigation_lock: Mutex::new(()),
            probe_lock: Mutex::new(()),
            refresh_lock: Mutex::new(()),
        })
    }

    pub async fn initialize_network_service(&self) -> Result<()> {
        // Startup and foreground commands must observe one completed adoption
        // before they validate sessions or mutate connection settings.
        self.network_service_initialized
            .get_or_try_init(|| self.initialize_network_service_inner())
            .await
            .map(|_| ())
    }

    async fn initialize_network_service_inner(&self) -> Result<()> {
        let status = match network_service::status().await {
            Ok(status) => status,
            Err(error) if error.code == "network_service_unavailable" => {
                return if self.settings_explicit.load(Ordering::Relaxed) {
                    self.clear_mismatched_session().await
                } else {
                    Ok(())
                };
            }
            Err(error) => return Err(error),
        };
        if self.settings_explicit.load(Ordering::Relaxed) {
            let settings = self.inner.lock().await.settings.clone();
            // Reconfiguring an unchanged service resets peer discovery and health.
            // Keep its live connection; ensure_direct still probes before use.
            let status = if service_settings_match(&settings, &status) {
                status
            } else {
                network_service::configure(&ServiceConfig {
                    server_url: settings.server_url,
                    discovery_url: settings.discovery_url,
                    allow_public_relay: false,
                    enabled: status.enabled,
                })
                .await?
            };
            self.apply_service_status(&status).await;
            return self.clear_mismatched_session().await;
        }

        self.adopt_service_status(status).await
    }

    async fn clear_mismatched_session(&self) -> Result<()> {
        let mut state = self.inner.lock().await;
        if state.session.as_ref().is_some_and(|session| {
            session.server_url != state.settings.server_url
        }) {
            clear_session_locked(&self.storage, &mut state)?;
        }
        Ok(())
    }

    pub async fn state_view(&self) -> TransportStateView {
        let state = self.inner.lock().await;
        state_to_view(&state)
    }

    pub async fn refresh_service_status(&self) {
        if let Ok(status) = network_service::status().await {
            self.apply_service_status(&status).await;
        }
    }

    pub async fn configure(&self, input: ConfigureInput) -> Result<TransportStateView> {
        self.initialize_network_service().await?;
        let server_url = validate_server_url(&input.server_url)?.to_string();
        let discovery_url = input
            .discovery_url
            .as_deref()
            .map(validate_discovery_url)
            .transpose()?
            .map(|url| url.to_string());
        let started = Instant::now();
        let probe = self.probe_at(&server_url).await?;
        validate_probe(&probe)?;

        let mut state = self.inner.lock().await;
        let previous_url = state.settings.server_url.clone();
        if previous_url.trim_end_matches('/') != server_url.trim_end_matches('/') {
            clear_session_locked(&self.storage, &mut state)?;
        }
        state.settings = ConnectionSettings {
            server_url,
            discovery_url,
            allow_public_relay: false,
        };
        self.storage.save_settings(&state.settings)?;
        self.settings_explicit.store(true, Ordering::Relaxed);
        state.connection = self.connection_status(&probe, started.elapsed()).await;
        Ok(state_to_view(&state))
    }

    pub async fn probe_current(&self) -> Result<ProbeResult> {
        self.initialize_network_service().await?;
        let _guard = self.probe_lock.lock().await;
        if !self.settings_explicit.load(Ordering::Relaxed) {
            if let Err(error) = self.adopt_service_settings().await
                && (!cfg!(debug_assertions) || error.code != "network_service_unavailable")
            {
                return Err(error);
            }
        }
        let settings = { self.inner.lock().await.settings.clone() };
        let started = Instant::now();
        let probe = match self.probe_at(&settings.server_url).await {
            Ok(probe) => probe,
            Err(error) => {
                self.mark_disconnected(&error).await;
                return Err(error);
            }
        };
        if let Err(error) = validate_probe(&probe) {
            self.mark_disconnected(&error).await;
            return Err(error);
        }
        let mut state = self.inner.lock().await;
        if state.settings.server_url != settings.server_url {
            return Err(TransportError::validation("address_changed", "服务地址已更改，请重试"));
        }
        state.connection = self.connection_status(&probe, started.elapsed()).await;
        let mode = state.connection.mode.clone();
        Ok(ProbeResult {
            probe,
            mode,
            latency_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn adopt_service_settings(&self) -> Result<()> {
        let status = network_service::status().await?;
        self.adopt_service_status(status).await
    }

    async fn adopt_service_status(&self, status: ServiceStatus) -> Result<()> {
        let status = if status
            .discovery_url
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            network_service::configure(&ServiceConfig {
                server_url: status.server_url,
                discovery_url: Some(crate::build_defaults::DISCOVERY_URL.to_string()),
                allow_public_relay: false,
                enabled: status.enabled,
            })
            .await?
        } else {
            status
        };
        let settings = ConnectionSettings {
            server_url: validate_server_url(&status.server_url)?.to_string(),
            discovery_url: status
                .discovery_url
                .as_deref()
                .map(validate_discovery_url)
                .transpose()?
                .map(|url| url.to_string()),
            allow_public_relay: false,
        };
        let mut state = self.inner.lock().await;
        if state.settings.server_url.trim_end_matches('/') != settings.server_url.trim_end_matches('/') {
            state.connection = ConnectionStatus::default();
        }
        apply_service_status_cached(&settings, &mut state.connection, &status);
        state.settings = settings;
        drop(state);
        self.clear_mismatched_session().await
    }

    pub async fn apply_service_status(&self, status: &ServiceStatus) {
        let mut state = self.inner.lock().await;
        let settings = state.settings.clone();
        apply_service_status_cached(&settings, &mut state.connection, status);
    }

    async fn probe_at(&self, server_url: &str) -> Result<ProbeData> {
        let url = build_api_url(server_url, "/api/probe", &BTreeMap::new())?;
        let (client, proxied) = self.http_client_with_mode().await?;
        let response = client
            .get(url)
            .timeout(if proxied {
                Duration::from_secs(20)
            } else {
                Duration::from_secs(4)
            })
            .send()
            .await
            .map_err(TransportError::from_reqwest)?;
        parse_typed_response(response).await
    }

    async fn ensure_direct(&self) -> Result<()> {
        let direct = {
            let state = self.inner.lock().await;
            state.connection.mode != ConnectionMode::Disconnected
                && state.connection.ready
        };
        if !direct {
            self.probe_current().await?;
        }
        Ok(())
    }

    pub async fn login(&self, mut input: LoginInput) -> Result<AuthResult> {
        self.ensure_direct().await?;
        let settings = { self.inner.lock().await.settings.clone() };
        let url = build_api_url(&settings.server_url, "/api/v1/auth/login", &BTreeMap::new())?;
        let payload = LoginPayload {
            username: &input.username,
            password: &input.password,
            // The API flag selects the 30-day refresh window. The desktop
            // login's local remember flag stays false, including on refresh.
            remember: true,
        };
        let response = self
            .http_client()
            .await?
            .post(url)
            .timeout(Duration::from_secs(20))
            .json(&payload)
            .send()
            .await
            .map_err(TransportError::from_reqwest);
        input.password.zeroize();
        let data: SessionData = parse_typed_response(response?).await?;
        let server_url = settings.server_url;
        let session = StoredSession {
            server_url,
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            access_expires_at_ms: now_ms().saturating_add(data.expires_in * 1_000),
            user: data.user.clone(),
            remember: input.remember,
        };
        let mut state = self.inner.lock().await;
        if state.settings.server_url != session.server_url {
            return Err(TransportError::validation("address_changed", "服务端地址已变更，请重新登录"));
        }
        if let Some(mut previous) = state.session.take() {
            previous.clear_secrets();
        }
        if input.remember {
            self.storage.save_session(&session)?;
        } else {
            self.storage.delete_session()?;
        }
        state.login_generation += 1;
        state.login_navigation = None;
        state.session = Some(session);
        Ok(AuthResult {
            authenticated: true,
            user: Some(data.user),
            expires_in: Some(data.expires_in),
            remember: input.remember,
        })
    }

    pub async fn restore(&self) -> Result<AuthResult> {
        self.initialize_network_service().await?;
        self.clear_mismatched_session().await?;
        self.ensure_direct().await?;
        let has_session = self.inner.lock().await.session.is_some();
        if !has_session {
            return Ok(AuthResult {
                authenticated: false,
                user: None,
                expires_in: None,
                remember: false,
            });
        }
        // A WebView reload should reuse a still-valid access token. Forcing
        // refresh here rotates the refresh token on every reload and makes a
        // normal DACP refresh depend on an unnecessary network round trip.
        match self.refresh_access().await {
            Ok(_) => {
                let state = self.inner.lock().await;
                let session = state.session.as_ref();
                Ok(AuthResult {
                    authenticated: session.is_some(),
                    user: session.map(|value| value.user.clone()),
                    expires_in: session.map(expires_in),
                    remember: session.is_some_and(|value| value.remember),
                })
            }
            Err(error) if error.status == Some(401) => {
                self.clear_session().await?;
                Ok(AuthResult {
                    authenticated: false,
                    user: None,
                    expires_in: None,
                    remember: false,
                })
            }
            Err(error) => Err(error),
        }
    }

    pub async fn logout(&self) -> Result<LogoutResult> {
        let (settings, token) = {
            let state = self.inner.lock().await;
            (
                state.settings.clone(),
                state
                    .session
                    .as_ref()
                    .map(|value| value.access_token.clone()),
            )
        };
        let mut remote_revoked = false;
        if let Some(mut token) = token {
            if let Ok(url) = build_api_url(
                &settings.server_url,
                "/api/v1/auth/logout",
                &BTreeMap::new(),
            ) {
                remote_revoked = self
                    .http_client()
                    .await?
                    .post(url)
                    .bearer_auth(&token)
                    .timeout(Duration::from_secs(10))
                    .send()
                    .await
                    .is_ok_and(|response| response.status().is_success());
            }
            token.zeroize();
        }
        self.clear_session().await?;
        Ok(LogoutResult {
            logged_out: true,
            remote_revoked,
        })
    }

    // A main-window reload replaces the shared snapshot. Never use this
    // snapshot to authorize API calls or persist it in session storage.
    pub async fn webview_request(&self, mut input: ApiRequestInput) -> Result<ApiResponse> {
        if input.method != "GET" || input.path != "/api/v1/auth/me" {
            return self.api_request(input).await;
        }
        let refresh = input.query.remove("refreshNavigation").as_deref() == Some("true");
        if input.query.len() != 1 || !input.query.get("includeMenus").is_some_and(|v| v == "true")
        {
            return self.api_request(input).await;
        }
        let generation = self.inner.lock().await.login_generation;
        let _guard = self.navigation_lock.lock().await;
        {
            let state = self.inner.lock().await;
            if state.session.is_none() || state.login_generation != generation {
                return Err(unauthenticated());
            }
            if let Some(snapshot) = state.login_navigation.as_ref().filter(|_| !refresh) {
                return Ok(snapshot.clone());
            }
        }
        let response = self.api_request(input).await?;
        let mut state = self.inner.lock().await;
        if state.login_generation != generation {
            return Err(unauthenticated());
        }
        if response.data.pointer("/data/navigation/items").is_some_and(Value::is_array)
            && response.data["code"] == "ok"
            && state.session.as_ref().is_some_and(|s| s.user["id"].is_string() && s.user["id"] == response.data["data"]["id"])
        {
            state.login_navigation = Some(response.clone());
        }
        Ok(response)
    }

    pub async fn api_request(&self, input: ApiRequestInput) -> Result<ApiResponse> {
        self.ensure_direct().await?;
        let method = Method::from_bytes(input.method.trim().to_uppercase().as_bytes())
            .map_err(|_| TransportError::validation("invalid_method", "请求方法无效"))?;
        let safe_to_replay = matches!(method, Method::GET | Method::HEAD | Method::OPTIONS)
            || input.idempotency_key.is_some();
        let generation = self.inner.lock().await.login_generation;
        self.fresh_access().await?;
        let response = self.send_api_request(&input, &method, generation).await;
        let response = match response {
            Ok(response) if response.status() == StatusCode::UNAUTHORIZED => {
                let _ = response.bytes().await;
                if self.inner.lock().await.login_generation != generation { return Err(unauthenticated()); }
                self.refresh_access_force(true).await?;
                if !safe_to_replay {
                    return Err(TransportError::server(
                        409,
                        "request_not_replayed",
                        "登录已续期，请重新提交当前写操作",
                        None,
                    ));
                }
                self.send_api_request(&input, &method, generation).await?
            }
            Ok(response) => response,
            Err(error) => {
                self.mark_disconnected(&error).await;
                return Err(error);
            }
        };
        if response.status() == StatusCode::UNAUTHORIZED {
            let error = parse_api_response(response)
                .await
                .expect_err("401 response must be an error");
            let mut state = self.inner.lock().await;
            if state.login_generation == generation {
                clear_session_locked(&self.storage, &mut state)?;
            }
            return Err(error);
        }
        let result = parse_api_response(response).await?;
        if self.inner.lock().await.login_generation != generation { return Err(unauthenticated()); }
        if method == Method::GET
            && input.path.split('?').next() == Some("/api/v1/auth/me")
            && let Some(user) = result.data.get("data").and_then(Value::as_object)
        {
            // Navigation is response-only. Keep it out of session storage and
            // subsequent transport state snapshots.
            let profile = user
                .iter()
                .filter(|(key, _)| key.as_str() != "navigation")
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            self.update_session_user(generation, Value::Object(profile)).await?;
        }
        Ok(result)
    }

    async fn send_api_request(
        &self,
        input: &ApiRequestInput,
        method: &Method,
        generation: u64,
    ) -> Result<Response> {
        let (settings, token) = self.session_snapshot(generation).await?;
        let url = build_api_url(&settings.server_url, &input.path, &input.query)?;
        validate_command_api_path(url.path())?;
        let client = self.http_client().await?;
        let mut request = client.request(method.clone(), url).bearer_auth(token);
        request = apply_headers(request, &input.headers)?;
        if let Some(key) = input.idempotency_key.as_deref() {
            validate_header_value(key)?;
            request = request.header("Idempotency-Key", key);
        }
        if let Some(body) = input.body.as_ref() {
            request = request.json(body);
        }
        request
            .timeout(timeout(input.timeout_ms))
            .send()
            .await
            .map_err(TransportError::from_reqwest)
    }

    pub async fn fresh_access(&self) -> Result<String> {
        let (token, expires_at) = {
            let state = self.inner.lock().await;
            let session = state.session.as_ref().ok_or_else(unauthenticated)?;
            (session.access_token.clone(), session.access_expires_at_ms)
        };
        if expires_at > now_ms().saturating_add(30_000) {
            return Ok(token);
        }
        self.refresh_access().await
    }

    pub async fn refresh_access(&self) -> Result<String> {
        self.refresh_access_force(false).await
    }

    pub async fn refresh_after_unauthorized(&self) -> Result<String> {
        self.refresh_access_force(true).await
    }

    async fn refresh_access_force(&self, force: bool) -> Result<String> {
        let _guard = self.refresh_lock.lock().await;
        let (settings, mut refresh_token, remember, server_url, generation) = {
            let state = self.inner.lock().await;
            let session = state.session.as_ref().ok_or_else(unauthenticated)?;
            if !force && session.access_expires_at_ms > now_ms().saturating_add(30_000) {
                return Ok(session.access_token.clone());
            }
            (
                state.settings.clone(),
                session.refresh_token.clone(),
                session.remember,
                session.server_url.clone(),
                state.login_generation,
            )
        };
        let url = build_api_url(
            &settings.server_url,
            "/api/v1/auth/refresh",
            &BTreeMap::new(),
        )?;
        let response = self
            .http_client()
            .await?
            .post(url)
            .timeout(Duration::from_secs(20))
            .json(&RefreshPayload {
                refresh_token: &refresh_token,
            })
            .send()
            .await
            .map_err(TransportError::from_reqwest);
        refresh_token.zeroize();
        let data: SessionData = match response {
            Ok(response) => match parse_typed_response(response).await {
                Ok(data) => data,
                Err(error) if error.status == Some(401) => {
                    let mut state = self.inner.lock().await;
                    if state.login_generation == generation {
                        clear_session_locked(&self.storage, &mut state)?;
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            },
            Err(error) => return Err(error),
        };
        let session = StoredSession {
            server_url,
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            access_expires_at_ms: now_ms().saturating_add(data.expires_in * 1_000),
            user: data.user,
            remember,
        };
        let access = session.access_token.clone();
        let mut state = self.inner.lock().await;
        if state.login_generation != generation {
            return Err(unauthenticated());
        }
        if remember {
            self.storage.save_session(&session)?;
        }
        if let Some(mut old) = state.session.replace(session) {
            old.clear_secrets();
        }
        Ok(access)
    }

    pub async fn clear_session(&self) -> Result<()> {
        let mut state = self.inner.lock().await;
        clear_session_locked(&self.storage, &mut state)
    }

    async fn update_session_user(&self, generation: u64, user: Value) -> Result<()> {
        let mut state = self.inner.lock().await;
        if state.login_generation != generation { return Err(unauthenticated()); }
        let Some(session) = state.session.as_mut() else {
            return Ok(());
        };
        session.user = user;
        if session.remember {
            self.storage.save_session(session)?;
        }
        Ok(())
    }

    pub async fn settings_and_token(&self) -> Result<(ConnectionSettings, String)> {
        self.ensure_direct().await?;
        let generation = self.inner.lock().await.login_generation;
        self.fresh_access().await?;
        self.session_snapshot(generation).await
    }

    async fn session_snapshot(&self, generation: u64) -> Result<(ConnectionSettings, String)> {
        let state = self.inner.lock().await;
        let session = state.session.as_ref().ok_or_else(unauthenticated)?;
        if state.login_generation != generation || session.server_url != state.settings.server_url {
            return Err(unauthenticated());
        }
        Ok((state.settings.clone(), session.access_token.clone()))
    }

    pub async fn client_event_context(&self) -> Result<ClientEventBinding> {
        let state = self.inner.lock().await;
        let session = state.session.as_ref().ok_or_else(unauthenticated)?;
        let user_id = session
            .user
            .get("id")
            .and_then(|value| match value {
                Value::String(value) => Some(value.clone()),
                Value::Number(value) => Some(value.to_string()),
                _ => None,
            })
            .ok_or_else(|| TransportError::storage("当前登录用户标识无效"))?;
        let key = crate::client_events::address_key(&session.server_url)?;
        ClientEventBinding::new(key, user_id)
    }

    pub async fn update_context(
        &self,
    ) -> Result<(reqwest::Client, ConnectionSettings, Option<String>)> {
        let has_session = self.inner.lock().await.session.is_some();
        let token = if has_session {
            Some(self.fresh_access().await?)
        } else {
            None
        };
        let settings = self.inner.lock().await.settings.clone();
        let api = self.http_client().await?;
        let client = if settings.server_url.starts_with("https://") { self.client.clone() } else { api.inner };
        Ok((client, settings, token))
    }

    pub async fn client(&self) -> Result<ApiClient> {
        self.http_client().await
    }

    async fn http_client(&self) -> Result<ApiClient> {
        self.http_client_with_mode().await.map(|(client, _)| client)
    }

    async fn http_client_with_mode(&self) -> Result<(ApiClient, bool)> {
        // Local development and the bundled single-machine server should not
        // depend on a stale relay/proxy instance. Keep loopback traffic on the
        // direct client; non-local endpoints retain the network-service path.
        let local_server = {
            let settings = self.inner.lock().await.settings.clone();
            is_loopback_server_url(&settings.server_url)
        };
        if local_server {
            return Ok((ApiClient { inner: self.client.clone(), proxied: false }, false));
        }
        match network_service::status().await {
            Ok(status) if status.enabled => {
                build_proxy_client(&status).map(|inner| (ApiClient { inner, proxied: true }, true))
            }
            Ok(_) => Err(TransportError::new(
                ErrorKind::Network,
                "network_service_paused",
                "本机网络服务已暂停",
            )),
            Err(error) if cfg!(debug_assertions) && error.code == "network_service_unavailable" => {
                Ok((ApiClient { inner: self.client.clone(), proxied: false }, false))
            }
            Err(error) => Err(error),
        }
    }

    async fn connection_status(&self, probe: &ProbeData, elapsed: Duration) -> ConnectionStatus {
        match network_service::status().await {
            Ok(status) if status.enabled => service_status(&status, probe, elapsed),
            _ => direct_status(probe, elapsed),
        }
    }

    pub async fn mark_disconnected(&self, error: &TransportError) {
        let mut state = self.inner.lock().await;
        state.connection = ConnectionStatus {
            last_error: Some(error.message.clone()),
            ..ConnectionStatus::default()
        };
    }
}

fn session_view(session: Option<&StoredSession>) -> SessionView {
    SessionView {
        authenticated: session.is_some(),
        user: session.map(|value| value.user.clone()),
        remember: session.is_some_and(|value| value.remember),
        expires_in: session.map(expires_in),
    }
}

fn expires_in(session: &StoredSession) -> u64 {
    session.access_expires_at_ms.saturating_sub(now_ms()) / 1_000
}

fn state_to_view(state: &RuntimeState) -> TransportStateView {
    TransportStateView {
        settings: state.settings.clone(),
        connection: state.connection.clone(),
        session: session_view(state.session.as_ref()),
    }
}

fn clear_session_locked(storage: &Storage, state: &mut RuntimeState) -> Result<()> {
    state.login_generation += 1;
    state.login_navigation = None;
    if let Some(mut session) = state.session.take() {
        session.clear_secrets();
    }
    storage.delete_session()
}

fn direct_status(probe: &ProbeData, elapsed: Duration) -> ConnectionStatus {
    ConnectionStatus {
        mode: ConnectionMode::Direct,
        api_version: Some(probe.api_version.clone()),
        ready: probe.ready,
        peer_available: false,
        latency_ms: Some(elapsed.as_millis() as u64),
        last_error: None,
    }
}

fn service_settings_match(settings: &ConnectionSettings, status: &ServiceStatus) -> bool {
    settings.server_url.trim_end_matches('/') == status.server_url.trim_end_matches('/')
        && settings
            .discovery_url
            .as_deref()
            .map(|url| url.trim_end_matches('/'))
            == status
                .discovery_url
                .as_deref()
                .map(|url| url.trim_end_matches('/'))
        && settings.allow_public_relay == status.allow_public_relay
}

fn service_status(
    status: &ServiceStatus,
    probe: &ProbeData,
    elapsed: Duration,
) -> ConnectionStatus {
    let mode = match status.mode.as_str() {
        "peer" => ConnectionMode::Peer,
        "direct" => ConnectionMode::Direct,
        _ => ConnectionMode::Disconnected,
    };
    ConnectionStatus {
        mode,
        api_version: Some(probe.api_version.clone()),
        ready: probe.ready,
        peer_available: status.peer_id.is_some(),
        latency_ms: Some(elapsed.as_millis() as u64),
        last_error: status.last_error.clone(),
    }
}

fn apply_service_status_cached(
    settings: &ConnectionSettings,
    connection: &mut ConnectionStatus,
    status: &ServiceStatus,
) {
    // A service status may downgrade the cache immediately. It may only
    // restore readiness when a prior Tauri probe verified this exact binding.
    let validated_address = connection.api_version.as_deref() == Some(SUPPORTED_API_VERSION)
        && status.server_url.trim_end_matches('/') == settings.server_url.trim_end_matches('/');
    let mode = match status.mode.as_str() {
        "direct" => ConnectionMode::Direct,
        "peer" => ConnectionMode::Peer,
        _ => ConnectionMode::Disconnected,
    };
    let ready = status.running
        && status.enabled
        && status.ready
        && validated_address
        && mode != ConnectionMode::Disconnected;

    connection.mode = if ready {
        mode
    } else {
        ConnectionMode::Disconnected
    };
    connection.ready = ready;
    connection.peer_available = ready && status.peer_id.is_some();
    connection.last_error = status.last_error.clone();
}

fn build_proxy_client(status: &ServiceStatus) -> Result<reqwest::Client> {
    let proxy_url = status.proxy_url.as_deref().ok_or_else(|| {
        TransportError::new(
            ErrorKind::Network,
            "network_proxy_unavailable",
            "本机网络代理尚未就绪",
        )
    })?;
    let proxy_token = status.proxy_token.as_deref().ok_or_else(|| {
        TransportError::new(
            ErrorKind::Network,
            "network_proxy_unavailable",
            "本机网络代理凭据缺失",
        )
    })?;
    let proxy_url =
        Url::parse(proxy_url).map_err(|_| TransportError::storage("本机网络代理地址无效"))?;
    if proxy_url.scheme() != "http" || proxy_url.host_str() != Some("127.0.0.1") || proxy_url.port().is_none() {
        return Err(TransportError::storage("本机网络代理地址无效"));
    }
    let proxy = reqwest::Proxy::all(proxy_url)
        .map_err(|_| TransportError::storage("本机网络代理地址无效"))?
        .basic_auth("rightdata", proxy_token);
    client_builder()?
        .no_proxy()
        .proxy(proxy)
        .http1_only()
        .pool_max_idle_per_host(0)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .user_agent("RightData-Desktop/0.1")
        .build()
        .map_err(|_| TransportError::storage("无法初始化本机网络代理"))
}

fn client_builder() -> Result<reqwest::ClientBuilder> {
    let mut builder = reqwest::Client::builder().add_root_certificate(
        reqwest::Certificate::from_pem(include_bytes!("../../platform/rightdata-ca.crt"))
            .map_err(|_| TransportError::storage("内置服务证书无效"))?,
    );
    #[cfg(debug_assertions)]
    if let Some(value) = std::env::var_os("RIGHTDATA_TEST_CA_PEM") {
        let path = std::path::PathBuf::from(value);
        if !path.is_absolute() {
            return Err(TransportError::validation(
                "invalid_test_ca",
                "RIGHTDATA_TEST_CA_PEM 必须是绝对路径",
            ));
        }
        let pem =
            std::fs::read(path).map_err(|_| TransportError::storage("无法读取测试 CA 证书"))?;
        let certificate = reqwest::Certificate::from_pem(&pem)
            .map_err(|_| TransportError::validation("invalid_test_ca", "测试 CA 证书无效"))?;
        builder = builder.add_root_certificate(certificate);
    }
    Ok(builder)
}

fn validate_probe(probe: &ProbeData) -> Result<()> {
    if probe.service != EXPECTED_SERVICE {
        return Err(TransportError::validation(
            "unexpected_service",
            "目标地址不是 RightData 服务",
        ));
    }
    if probe.api_version != SUPPORTED_API_VERSION {
        return Err(TransportError::validation(
            "incompatible_api",
            "服务端接口版本不兼容",
        ));
    }
    if !probe.ready {
        return Err(TransportError::new(
            ErrorKind::Server,
            "service_not_ready",
            "服务端尚未就绪",
        ));
    }
    Ok(())
}

pub fn validate_server_url(value: &str) -> Result<Url> {
    let mut url = Url::parse(value.trim())
        .map_err(|_| TransportError::validation("invalid_server_url", "服务端地址格式无效"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(TransportError::validation(
            "invalid_server_url",
            "服务端地址仅支持 HTTP 或 HTTPS",
        ));
    }
    if url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || (url.path() != "/" && !url.path().is_empty())
    {
        return Err(TransportError::validation(
            "invalid_server_url",
            "服务端地址只能包含协议、主机和端口",
        ));
    }
    url.set_path("");
    Ok(url)
}

fn is_loopback_server_url(value: &str) -> bool {
    Url::parse(value)
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1"))
        })
        .unwrap_or(false)
}

fn validate_discovery_url(value: &str) -> Result<Url> {
    let url = validate_server_url(value)
        .map_err(|_| TransportError::validation("invalid_discovery_url", "发现服务地址格式无效"))?;
    Ok(url)
}

pub fn build_api_url(
    server_url: &str,
    path: &str,
    query: &BTreeMap<String, String>,
) -> Result<Url> {
    if path.contains('#') {
        return Err(TransportError::validation(
            "invalid_api_path",
            "接口路径不能包含片段",
        ));
    }
    let base = validate_server_url(server_url)?;
    let url = base
        .join(path)
        .map_err(|_| TransportError::validation("invalid_api_path", "接口路径无效"))?;
    if url.origin() != base.origin() || (url.path() != "/api" && !url.path().starts_with("/api/")) {
        return Err(TransportError::validation(
            "invalid_api_path",
            "仅允许访问当前服务的 /api 路径",
        ));
    }
    let mut url = url;
    if !query.is_empty() {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in query {
            pairs.append_pair(key, value);
        }
    }
    Ok(url)
}

pub fn validate_command_api_path(path: &str) -> Result<()> {
    match path {
        "/api/v1/auth/login"
        | "/api/v1/auth/refresh"
        | "/api/v1/auth/document-ticket"
        | "/api/docs/session" => Err(TransportError::validation(
            "protected_auth_endpoint",
            "该认证操作只能通过专用桌面命令执行",
        )),
        _ => Ok(()),
    }
}

fn apply_headers(
    mut request: reqwest::RequestBuilder,
    headers: &BTreeMap<String, String>,
) -> Result<reqwest::RequestBuilder> {
    for (name, value) in headers {
        let normalized = name.trim().to_ascii_lowercase();
        if !matches!(
            normalized.as_str(),
            "accept"
                | "content-type"
                | "x-rightdata-source"
                | "if-none-match"
                | "if-match"
                | "range"
        ) {
            return Err(TransportError::validation(
                "header_not_allowed",
                "请求头不在允许列表中",
            ));
        }
        validate_header_value(value)?;
        request = request.header(name, value);
    }
    Ok(request)
}

fn validate_header_value(value: &str) -> Result<()> {
    if value.contains('\r') || value.contains('\n') || value.len() > 8_192 {
        return Err(TransportError::validation(
            "invalid_header",
            "请求头内容无效",
        ));
    }
    Ok(())
}

fn timeout(value: Option<u64>) -> Duration {
    Duration::from_millis(
        value
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(1_000, MAX_TIMEOUT_MS),
    )
}

pub async fn parse_api_response(response: Response) -> Result<ApiResponse> {
    let status = response.status().as_u16();
    let request_id = response
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(ToOwned::to_owned);
    let mut headers = BTreeMap::new();
    for name in [
        "content-type",
        "content-length",
        "etag",
        "content-disposition",
        "x-request-id",
    ] {
        if let Some(value) = response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
        {
            headers.insert(name.to_string(), value.to_string());
        }
    }
    let bytes =
        read_response_limited(response, MAX_API_RESPONSE_BYTES, status, request_id.clone()).await?;
    let data = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    if !(200..300).contains(&status) {
        return Err(error_from_value(status, &data, request_id));
    }
    Ok(ApiResponse {
        status,
        headers,
        data,
        request_id,
    })
}

async fn parse_typed_response<T: DeserializeOwned>(response: Response) -> Result<T> {
    let status = response.status().as_u16();
    let header_request_id = response
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(ToOwned::to_owned);
    let bytes = read_response_limited(
        response,
        MAX_AUTH_RESPONSE_BYTES,
        status,
        header_request_id.clone(),
    )
    .await?;
    // Gate on HTTP status before decoding a successful authentication envelope.
    // Proxies can return an empty body or HTML for gateway failures.
    if !(200..300).contains(&status) {
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        return Err(error_from_value(status, &value, header_request_id));
    }
    let envelope: Envelope<T> = serde_json::from_slice(&bytes).map_err(|_| {
        TransportError::server(
            status,
            "invalid_response",
            "服务端返回内容无法解析",
            header_request_id.clone(),
        )
    })?;
    if !(200..300).contains(&status) || envelope.code != "ok" {
        return Err(TransportError::server(
            status,
            envelope.code,
            if envelope.message.is_empty() {
                "请求失败".into()
            } else {
                envelope.message
            },
            envelope.request_id.or(header_request_id),
        ));
    }
    envelope.data.ok_or_else(|| {
        TransportError::server(
            status,
            "invalid_response",
            "服务端响应缺少数据",
            envelope.request_id.or(header_request_id),
        )
    })
}

async fn read_response_limited(
    response: Response,
    limit: usize,
    status: u16,
    request_id: Option<String>,
) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(TransportError::server(
            status,
            "response_too_large",
            "服务端响应超过客户端限制",
            request_id,
        ));
    }
    let mut bytes = Vec::with_capacity(
        response
            .content_length()
            .unwrap_or_default()
            .min(limit as u64) as usize,
    );
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(TransportError::from_reqwest)?;
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(TransportError::server(
                status,
                "response_too_large",
                "服务端响应超过客户端限制",
                request_id,
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn error_from_value(
    status: u16,
    value: &Value,
    header_request_id: Option<String>,
) -> TransportError {
    let (default_code, default_message) = match status {
        401 => ("unauthenticated", "登录已失效，请重新登录"),
        403 => ("forbidden", "没有操作权限"),
        408 | 504 => ("gateway_timeout", "连接服务超时，请稍后重试"),
        429 => ("rate_limited", "请求较多，请稍后重试"),
        502 => ("backend_unavailable", "暂时无法连接服务，请稍后重试"),
        503 => ("service_unavailable", "服务暂不可用，请稍后重试"),
        _ => ("request_failed", "请求失败，请重试"),
    };
    let code = value
        .get("code")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && *value != "ok")
        .unwrap_or(default_code);
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(default_message);
    let request_id = value
        .get("requestId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or(header_request_id);
    TransportError::server(status, code, message, request_id)
}

fn unauthenticated() -> TransportError {
    TransportError::server(401, "unauthenticated", "请先登录", None)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn long_session_is_memory_only() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/runtime").join(uuid::Uuid::new_v4().to_string());
        let state = AppState::new(root.clone()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        {
            let mut runtime = state.inner.lock().await;
            runtime.settings.server_url = format!("http://{}", listener.local_addr().unwrap());
            runtime.connection.mode = ConnectionMode::Direct;
            runtime.connection.ready = true;
        }
        let serve = tokio::spawn(async move {
            for login in [true, false] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") {
                    bytes.push(socket.read_u8().await.unwrap());
                }
                let headers = String::from_utf8(bytes).unwrap().to_lowercase();
                let len = headers.lines().find_map(|line| line.strip_prefix("content-length: ")).unwrap().parse::<usize>().unwrap();
                let mut data = vec![0; len];
                socket.read_exact(&mut data).await.unwrap();
                let json: Value = serde_json::from_slice(&data).unwrap();
                if login {
                    assert_eq!(json["remember"], true);
                } else {
                    assert_eq!(json["refreshToken"], "test-refresh");
                }
                let body = serde_json::json!({"code":"ok","data":{"accessToken":"test-access","refreshToken":"test-refresh","expiresIn":900,"user":{"id":"a"}}}).to_string();
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let auth = state.login(LoginInput { username: "a".into(), password: "test".into(), remember: false }).await.unwrap();
        assert!(!auth.remember);
        assert!(state.storage.load_session().unwrap().is_none());
        state.refresh_after_unauthorized().await.unwrap();
        serve.await.unwrap();
        assert!(state.storage.load_session().unwrap().is_none());
        drop(state);
        let restarted = AppState::new(root.clone()).unwrap();
        assert!(restarted.inner.lock().await.session.is_none());
        drop(restarted);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn login_navigation_is_shared_until_reload_or_logout() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/runtime").join(uuid::Uuid::new_v4().to_string());
        let state = AppState::new(root.clone()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let make_session = || StoredSession {
            server_url: url.clone(), access_token: "test".into(), refresh_token: "test".into(),
            access_expires_at_ms: now_ms() + 600_000, user: serde_json::json!({"id":"a"}), remember: false,
        };
        {
            let mut runtime = state.inner.lock().await;
            runtime.settings.server_url = url.clone();
            runtime.connection.mode = ConnectionMode::Direct;
            runtime.connection.ready = true;
        }
        state.set_test_session(make_session()).await;
        let serve = tokio::spawn(async move {
            for version in [1, 2, 3] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let headers = read_request_headers(&mut socket).await;
                assert!(!String::from_utf8_lossy(&headers).contains("refreshNavigation"));
                let body = serde_json::json!({"code":"ok","data":{"id":"a","authzRevision":version,"navigation":{"items":[]}}}).to_string();
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        let read = |refresh: bool| {
            let mut query = BTreeMap::from([("includeMenus".into(), "true".into())]);
            if refresh {
                query.insert("refreshNavigation".into(), "true".into());
            }
            state.webview_request(ApiRequestInput {
                method: "GET".into(), path: "/api/v1/auth/me".into(), query,
                headers: BTreeMap::new(), body: None, timeout_ms: Some(3000), idempotency_key: None,
            })
        };
        let (a,b) = tokio::join!(read(false), read(false));
        assert_eq!(a.unwrap().data["data"]["authzRevision"], 1);
        assert_eq!(b.unwrap().data["data"]["authzRevision"], 1);
        assert_eq!(read(true).await.unwrap().data["data"]["authzRevision"], 2);
        assert_eq!(read(false).await.unwrap().data["data"]["authzRevision"], 2);
        state.clear_session().await.unwrap();
        assert!(read(false).await.is_err());
        state.set_test_session(make_session()).await;
        assert_eq!(read(false).await.unwrap().data["data"]["authzRevision"], 3);
        serve.await.unwrap();
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn gateway_errors_keep_http_status_even_with_empty_or_html_bodies() {
        for body in ["", "<html>Bad Gateway</html>"] {
            for typed in [false, true] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let address = listener.local_addr().unwrap();
                let reply = format!(
                    "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html\r\nX-Request-ID: gateway-test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                tokio::spawn(async move {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let _ = read_request_headers(&mut stream).await;
                    stream.write_all(reply.as_bytes()).await.unwrap();
                });
                let response = reqwest::Client::builder()
                    .no_proxy()
                    .build()
                    .unwrap()
                    .get(format!("http://{address}/api/v1/auth/me"))
                    .send()
                    .await
                    .unwrap();
                let error = if typed {
                    parse_typed_response::<Value>(response).await.unwrap_err()
                } else {
                    parse_api_response(response).await.unwrap_err()
                };
                assert_eq!(error.status, Some(502));
                assert_eq!(error.code, "backend_unavailable");
                assert!(error.retryable);
                assert_eq!(error.request_id.as_deref(), Some("gateway-test"));
            }
        }
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn development_stays_on_local_server() {
        if !crate::local_development() {return;}
        let root=PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/runtime").join(uuid::Uuid::new_v4().to_string());
        let state=AppState::new(root.clone()).unwrap();
        state.initialize_network_service().await.unwrap();
        assert_eq!(state.inner.lock().await.settings.server_url, "http://127.0.0.1:8003");
        assert!(network_service::status().await.is_err());
        drop(state);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn service_status_fixture(enabled: bool, ready: bool) -> ServiceStatus {
        ServiceStatus {
            running: true,
            enabled,
            auto_start: false,
            device_id: "test-device".into(),
            server_url: "http://127.0.0.1:8003".into(),
            discovery_url: None,
            allow_public_relay: false,
            proxy_url: None,
            proxy_token: None,
            mode: if ready { "direct" } else { "disconnected" }.into(),
            ready,
            peer_id: None,
            last_error: None,
        }
    }

    #[test]
    fn startup_reuses_only_matching_service_configuration() {
        let mut status = service_status_fixture(true, true);
        let settings = ConnectionSettings {
            server_url: "http://127.0.0.1:8003/".into(),
            discovery_url: Some("https://discovery.example.test/".into()),
            allow_public_relay: false,
        };
        status.discovery_url = Some("https://discovery.example.test".into());
        assert!(service_settings_match(&settings, &status));
        // Pausing and health changes must not cause configuration resets.
        status.enabled = false;
        status.ready = false;
        assert!(service_settings_match(&settings, &status));
        let mut changed = status.clone();
        changed.server_url = "http://127.0.0.1:8004".into();
        assert!(!service_settings_match(&settings, &changed));
        changed = status.clone();
        changed.discovery_url = None;
        assert!(!service_settings_match(&settings, &changed));
        changed = status.clone();
        changed.allow_public_relay = true;
        assert!(!service_settings_match(&settings, &changed));
    }

    async fn read_request_headers(stream: &mut tokio::net::TcpStream) -> Vec<u8> {
        let mut request = Vec::new();
        let mut buffer = [0u8; 1024];
        while !request.windows(4).any(|value| value == b"\r\n\r\n") {
            let count = stream.read(&mut buffer).await.unwrap();
            assert!(count > 0, "proxy client closed before sending headers");
            request.extend_from_slice(&buffer[..count]);
            assert!(
                request.len() <= 8 * 1024,
                "proxy request headers are too large"
            );
        }
        request
    }

    #[test]
    fn server_url_rejects_credentials_and_paths() {
        assert!(validate_server_url("http://127.0.0.1:8003").is_ok());
        assert!(validate_server_url("https://user:pass@example.test").is_err());
        assert!(validate_server_url("https://example.test/api").is_err());
    }

    #[test]
    fn loopback_addresses_are_recognized() {
        assert!(is_loopback_server_url("http://127.0.0.1:8003"));
        assert!(is_loopback_server_url("http://localhost:8003/"));
        assert!(is_loopback_server_url("http://[::1]:8003"));
        assert!(!is_loopback_server_url("https://service.example.test"));
    }

    #[test]
    fn api_url_stays_on_bound_origin_and_api_prefix() {
        let empty = BTreeMap::new();
        assert!(build_api_url("http://127.0.0.1:8003", "/api/v1/health?x=1", &empty).is_ok());
        assert!(
            build_api_url("http://127.0.0.1:8003", "https://example.test/api", &empty).is_err()
        );
        assert!(build_api_url("http://127.0.0.1:8003", "/api/../private", &empty).is_err());
    }

    #[test]
    fn paused_service_downgrades_cached_connection_without_forgetting_verified_address() {
        let settings = ConnectionSettings {
            server_url: "http://127.0.0.1:8003".into(),
            discovery_url: None,
            allow_public_relay: false,
        };
        let mut connection = direct_status(
            &ProbeData {
                service: EXPECTED_SERVICE.into(),
                api_version: SUPPORTED_API_VERSION.into(),
                ready: true,
            },
            Duration::from_millis(12),
        );

        apply_service_status_cached(
            &settings,
            &mut connection,
            &service_status_fixture(false, false),
        );

        assert_eq!(connection.mode, ConnectionMode::Disconnected);
        assert!(!connection.ready);
        assert!(!connection.peer_available);
        assert_eq!(
            connection.api_version.as_deref(),
            Some(SUPPORTED_API_VERSION)
        );
    }

    #[test]
    fn service_ready_does_not_promote_connection_before_probe_validation() {
        let settings = ConnectionSettings {
            server_url: "http://127.0.0.1:8003".into(),
            discovery_url: None,
            allow_public_relay: false,
        };
        let mut connection = ConnectionStatus::default();

        apply_service_status_cached(
            &settings,
            &mut connection,
            &service_status_fixture(true, true),
        );

        assert_eq!(connection.mode, ConnectionMode::Disconnected);
        assert!(!connection.ready);
    }

    #[tokio::test]
    async fn proxy_client_opens_a_new_connection_for_each_request() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut first, _) = listener.accept().await.unwrap();
            let first_headers = read_request_headers(&mut first).await;
            assert!(first_headers.starts_with(b"GET http://backend.test:8080/api/v1/health "));
            first
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
                )
                .await
                .unwrap();

            let (mut second, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
                .await
                .expect("the second request reused the first proxy connection")
                .unwrap();
            let second_headers = read_request_headers(&mut second).await;
            assert!(second_headers.starts_with(b"GET http://backend.test:8080/api/v1/health "));
            second
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
            drop(first);
        });

        let status = ServiceStatus {
            running: true,
            enabled: true,
            auto_start: false,
            device_id: "test-device".into(),
            server_url: "http://backend.test:8080".into(),
            discovery_url: None,
            allow_public_relay: false,
            proxy_url: Some(format!("http://{proxy_address}")),
            proxy_token: Some("test-token".into()),
            mode: "peer".into(),
            ready: true,
            peer_id: Some("test-peer".into()),
            last_error: None,
        };
        let client = build_proxy_client(&status).unwrap();
        for _ in 0..2 {
            let response = client
                .get("http://backend.test:8080/api/v1/health")
                .timeout(Duration::from_secs(3))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.text().await.unwrap(), "ok");
        }
        server.await.unwrap();
    }
}

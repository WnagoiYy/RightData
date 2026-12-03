use crate::error::{Result, TransportError};
use crate::models::{ConnectionSettings, TransportLogEntry};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::{Zeroize, Zeroizing};

const SESSION_MAGIC: &[u8; 8] = b"RDSESS01";
const SESSION_AAD: &[u8] = b"rightdata/client-session/v1";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SettingsMigrations {
    discovery_default_v1: bool,
    published_addresses: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsDocument {
    #[serde(flatten)]
    settings: ConnectionSettings,
    #[serde(default)]
    migrations: SettingsMigrations,
}

impl SettingsDocument {
    fn current(settings: ConnectionSettings) -> Self {
        Self {
            settings,
            migrations: SettingsMigrations {
                discovery_default_v1: true,
                published_addresses: crate::build_defaults::published_address_stamp(),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSession {
    pub instance_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub access_expires_at_ms: u64,
    pub user: Value,
    pub remember: bool,
}

impl StoredSession {
    pub fn clear_secrets(&mut self) {
        self.access_token.zeroize();
        self.refresh_token.zeroize();
    }
}

pub struct Storage {
    root: PathBuf,
}

impl Storage {
    pub fn new(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root)
            .map_err(|_| TransportError::storage("无法创建客户端本地数据目录"))?;
        Ok(Self { root })
    }

    pub fn load_settings(&self) -> Result<ConnectionSettings> {
        let path = self.root.join("connection.json");
        if !path.exists() {
            return Ok(ConnectionSettings::default());
        }
        let bytes = fs::read(&path).map_err(|_| TransportError::storage("无法读取连接设置"))?;
        let mut document: SettingsDocument = crate::connection_address::decode_document(&bytes)
            .map_err(|_| TransportError::storage("连接设置已损坏"))?;
        crate::build_defaults::apply_published_addresses(
            &mut document.migrations.published_addresses,
            &mut document.settings.server_url,
            &mut document.settings.discovery_url,
            &mut document.settings.bound_instance_id,
        );
        if !document.migrations.discovery_default_v1 {
            if document
                .settings
                .discovery_url
                .as_deref()
                .is_none_or(|value| value.trim().is_empty())
            {
                document.settings.discovery_url =
                    Some(crate::build_defaults::DISCOVERY_URL.to_string());
            }
            document.migrations.discovery_default_v1 = true;
        }
        let migrated = crate::connection_address::encode_document(&document)
            .map_err(|_| TransportError::storage("无法编码连接设置"))?;
        if migrated != bytes {
            self.atomic_write(&path, &migrated)?;
        }
        Ok(document.settings)
    }

    pub fn has_settings(&self) -> bool {
        self.root.join("connection.json").is_file()
    }

    pub fn save_settings(&self, settings: &ConnectionSettings) -> Result<()> {
        let bytes = crate::connection_address::encode_document(&SettingsDocument::current(
            settings.clone(),
        ))
        .map_err(|_| TransportError::storage("无法编码连接设置"))?;
        self.atomic_write(&self.root.join("connection.json"), &bytes)
    }

    pub fn load_session(&self) -> Result<Option<StoredSession>> {
        let Some(plaintext) = self.load_protected("session.enc", SESSION_AAD)? else {
            return Ok(None);
        };
        serde_json::from_slice(&plaintext)
            .map(Some)
            .map_err(|_| TransportError::storage("登录恢复信息已损坏"))
    }

    pub fn load_dacp_credential(&self) -> Result<Option<Zeroizing<String>>> {
        self.load_protected("credential.enc", b"rightdata/dacp-credential/v1")?
            .map(|bytes| {
                String::from_utf8(bytes.to_vec())
                    .map(Zeroizing::new)
                    .map_err(|_| TransportError::storage("本机 DACP 凭证已损坏"))
            })
            .transpose()
    }

    pub fn save_dacp_credential(&self, credential: &str) -> Result<()> {
        self.save_protected(
            "credential.enc",
            b"rightdata/dacp-credential/v1",
            credential.as_bytes(),
        )
    }

    pub fn load_app_secret(&self, name: &str, aad: &[u8]) -> Result<Option<Zeroizing<String>>> {
        self.load_protected(name, aad)?
            .map(|bytes| {
                String::from_utf8(bytes.to_vec())
                    .map(Zeroizing::new)
                    .map_err(|_| TransportError::storage("本机配置已损坏"))
            })
            .transpose()
    }

    pub fn save_app_secret(&self, name: &str, aad: &[u8], value: &str) -> Result<()> {
        self.save_protected(name, aad, value.as_bytes())
    }

    fn load_protected(&self, name: &str, aad: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let path = self.root.join(name);
        if !path.exists() {
            return Ok(None);
        }
        let encrypted =
            fs::read(path).map_err(|_| TransportError::storage("无法读取登录恢复信息"))?;
        if encrypted.len() < SESSION_MAGIC.len() + 12 || &encrypted[..8] != SESSION_MAGIC {
            return Err(TransportError::storage("登录恢复信息格式无效"));
        }
        let key = self.read_or_create_key(false)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| TransportError::storage("无法初始化本地凭据保护"))?;
        let nonce = Nonce::from_slice(&encrypted[8..20]);
        let plaintext = cipher
            .decrypt(
                nonce,
                aes_gcm::aead::Payload {
                    msg: &encrypted[20..],
                    aad,
                },
            )
            .map_err(|_| TransportError::storage("登录恢复信息无法解密"))?;
        Ok(Some(Zeroizing::new(plaintext)))
    }

    pub fn save_session(&self, session: &StoredSession) -> Result<()> {
        let plaintext = Zeroizing::new(
            serde_json::to_vec(session)
                .map_err(|_| TransportError::storage("无法编码登录恢复信息"))?,
        );
        self.save_protected("session.enc", SESSION_AAD, &plaintext)
    }

    fn save_protected(&self, name: &str, aad: &[u8], plaintext: &[u8]) -> Result<()> {
        let key = self.read_or_create_key(true)?;
        let cipher = Aes256Gcm::new_from_slice(&key)
            .map_err(|_| TransportError::storage("无法初始化本地凭据保护"))?;
        let mut nonce_bytes = [0_u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                aes_gcm::aead::Payload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|_| TransportError::storage("无法保护登录恢复信息"))?;
        let mut output = Vec::with_capacity(20 + ciphertext.len());
        output.extend_from_slice(SESSION_MAGIC);
        output.extend_from_slice(&nonce_bytes);
        output.extend_from_slice(&ciphertext);
        self.atomic_write(&self.root.join(name), &output)
    }

    pub fn delete_session(&self) -> Result<()> {
        let path = self.root.join("session.enc");
        if path.exists() {
            fs::remove_file(path).map_err(|_| TransportError::storage("无法清除登录恢复信息"))?;
        }
        Ok(())
    }

    pub fn load_transport_logs(&self) -> Result<Vec<TransportLogEntry>> {
        let path = self.root.join("transport-logs.json");
        if !path.exists() {
            return Ok(Vec::new());
        }
        let bytes = fs::read(path).map_err(|_| TransportError::storage("无法读取本地中转日志"))?;
        serde_json::from_slice(&bytes).map_err(|_| TransportError::storage("本地中转日志已损坏"))
    }

    pub fn save_transport_logs(&self, entries: &[TransportLogEntry]) -> Result<()> {
        let bytes = serde_json::to_vec(entries)
            .map_err(|_| TransportError::storage("无法编码本地中转日志"))?;
        self.atomic_write(&self.root.join("transport-logs.json"), &bytes)
    }

    fn read_or_create_key(&self, create: bool) -> Result<Zeroizing<Vec<u8>>> {
        let path = self.root.join("session.key");
        if path.exists() {
            let key =
                fs::read(path).map_err(|_| TransportError::storage("无法读取本地凭据保护密钥"))?;
            if key.len() != 32 {
                return Err(TransportError::storage("本地凭据保护密钥已损坏"));
            }
            return Ok(Zeroizing::new(key));
        }
        if !create {
            return Err(TransportError::storage("本地凭据保护密钥不存在"));
        }
        let mut key = Zeroizing::new(vec![0_u8; 32]);
        rand::rngs::OsRng.fill_bytes(&mut key);
        self.atomic_write(&path, &key)?;
        Ok(key)
    }

    fn atomic_write(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        let temporary = path.with_extension("tmp");
        fs::write(&temporary, bytes)
            .map_err(|_| TransportError::storage("无法写入客户端本地数据"))?;
        let backup = path.with_extension(format!("backup-{}", uuid::Uuid::new_v4()));
        let had_previous = path.exists();
        if had_previous && fs::rename(path, &backup).is_err() {
            let _ = fs::remove_file(&temporary);
            return Err(TransportError::storage("无法替换客户端本地数据"));
        }
        if fs::rename(&temporary, path).is_err() {
            if had_previous {
                let _ = fs::rename(&backup, path);
            }
            let _ = fs::remove_file(&temporary);
            return Err(TransportError::storage("无法提交客户端本地数据"));
        }
        if had_previous {
            let _ = fs::remove_file(backup);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_root(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/runtime/rust-tests")
            .join(format!("{name}-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn dacp_credential_is_encrypted_and_separate_from_application_session() {
        let root = test_root("dacp-credential");
        let storage = Storage::new(root.clone()).unwrap();
        let session = StoredSession {
            instance_id: "test".into(),
            access_token: "application-session".into(),
            refresh_token: "application-refresh".into(),
            access_expires_at_ms: 123,
            user: serde_json::json!({"id":"user-a"}),
            remember: true,
        };
        storage.save_session(&session).unwrap();
        let original = fs::read(root.join("session.enc")).unwrap();
        storage.save_dacp_credential("dacp-test-session").unwrap();
        assert_eq!(
            storage.load_dacp_credential().unwrap().unwrap().as_str(),
            "dacp-test-session"
        );
        assert!(
            !fs::read(root.join("credential.enc"))
                .unwrap()
                .windows(b"dacp-test-session".len())
                .any(|bytes| bytes == b"dacp-test-session")
        );
        assert_eq!(fs::read(root.join("session.enc")).unwrap(), original);
        storage
            .save_dacp_credential("updated-test-session")
            .unwrap();
        assert_eq!(
            storage.load_session().unwrap().unwrap().access_token,
            session.access_token
        );
        fs::copy(root.join("session.enc"), root.join("credential.enc")).unwrap();
        assert!(storage.load_dacp_credential().is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_empty_discovery_is_migrated_once_and_explicit_clear_is_preserved() {
        let root = test_root("settings-discovery-migration");
        let storage = Storage::new(root.clone()).unwrap();
        fs::write(
            root.join("connection.json"),
            br#"{
  "serverUrl": "https://service.example",
  "discoveryUrl": null,
  "allowPublicRelay": false,
  "boundInstanceId": "instance-a"
}"#,
        )
        .unwrap();

        let migrated = storage.load_settings().unwrap();
        assert_eq!(
            migrated.discovery_url.as_deref(),
            Some(crate::build_defaults::DISCOVERY_URL)
        );
        let document: Value =
            serde_json::from_slice(&fs::read(root.join("connection.json")).unwrap()).unwrap();
        assert_eq!(
            document.pointer("/migrations/discoveryDefaultV1"),
            Some(&Value::Bool(true))
        );
        assert!(document["serverUrl"].as_str().unwrap().starts_with("rd1:"));
        assert!(
            document["discoveryUrl"]
                .as_str()
                .unwrap()
                .starts_with("rd1:")
        );
        assert_eq!(
            storage.load_settings().unwrap().server_url,
            "https://service.example"
        );

        let mut cleared = migrated;
        cleared.discovery_url = None;
        storage.save_settings(&cleared).unwrap();
        assert_eq!(storage.load_settings().unwrap().discovery_url, None);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_custom_discovery_is_not_overwritten() {
        let root = test_root("settings-custom-discovery");
        let storage = Storage::new(root.clone()).unwrap();
        fs::write(
            root.join("connection.json"),
            br#"{
  "serverUrl": "https://service.example",
  "discoveryUrl": "https://discovery.example",
  "allowPublicRelay": true,
  "boundInstanceId": null
}"#,
        )
        .unwrap();

        let settings = storage.load_settings().unwrap();
        assert_eq!(
            settings.discovery_url.as_deref(),
            Some("https://discovery.example")
        );
        let stored = fs::read_to_string(root.join("connection.json")).unwrap();
        assert!(!stored.contains("https://"));
        assert_eq!(
            storage.load_settings().unwrap().discovery_url,
            settings.discovery_url
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn encrypted_session_round_trip_does_not_store_tokens_as_plaintext() {
        let root = test_root("storage");
        let storage = Storage::new(root.clone()).unwrap();
        let session = StoredSession {
            instance_id: "instance-a".into(),
            access_token: "plain-access-secret".into(),
            refresh_token: "plain-refresh-secret".into(),
            access_expires_at_ms: 123,
            user: serde_json::json!({"id":"user-a"}),
            remember: true,
        };
        storage.save_session(&session).unwrap();
        let encrypted = fs::read(root.join("session.enc")).unwrap();
        assert!(
            !encrypted
                .windows(19)
                .any(|part| part == b"plain-access-secret")
        );
        assert_eq!(
            storage.load_session().unwrap().unwrap().refresh_token,
            "plain-refresh-secret"
        );
        fs::remove_dir_all(root).unwrap();
    }
}

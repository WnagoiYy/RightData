use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

const PREFIX: &str = "rd1:";

#[cfg(test)]
#[path = "../../test/client/connection-address.rs"]
mod tests;

// Only the two address fields are encoded; runtime and IPC values stay unchanged.
pub fn encode_document<T: Serialize>(document: &T) -> serde_json::Result<Vec<u8>> {
    let mut value = serde_json::to_value(document)?;
    for field in ["serverUrl", "discoveryUrl"] {
        if let Some(address) = value.get(field).and_then(Value::as_str) {
            let encoded = if address.trim().is_empty() {
                String::new()
            } else {
                format!(
                    "{PREFIX}{}",
                    URL_SAFE_NO_PAD.encode(address.trim().as_bytes())
                )
            };
            value[field] = Value::String(encoded);
        }
    }
    serde_json::to_vec_pretty(&value)
}

pub fn decode_document<T: DeserializeOwned>(bytes: &[u8]) -> serde_json::Result<T> {
    let mut value: Value = serde_json::from_slice(bytes)?;
    for field in ["serverUrl", "discoveryUrl"] {
        if let Some(payload) = value
            .get(field)
            .and_then(Value::as_str)
            .and_then(|address| address.trim().strip_prefix(PREFIX))
        {
            let decoded = URL_SAFE_NO_PAD
                .decode(payload)
                .ok()
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .filter(|address| !address.trim().is_empty() && !address.starts_with(PREFIX))
                .ok_or_else(|| {
                    <serde_json::Error as serde::de::Error>::custom("连接地址编码无效")
                })?;
            value[field] = Value::String(decoded.trim().to_string());
        }
    }
    serde_json::from_value(value)
}

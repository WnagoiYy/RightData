use super::*;
use serde_json::json;

#[test]
fn encoded_document_preserves_addresses_and_other_settings() {
    let original = json!({
        "serverUrl": "http://127.0.0.1:8003",
        "discoveryUrl": "https://示例.测试/节点",
        "boundInstanceId": "instance-a", "enabled": false, "allowPublicRelay": true,
        "migrations": {"discoveryDefaultV1": true}
    });
    let bytes = encode_document(&original).unwrap();
    let stored: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(stored["serverUrl"], "rd1:aHR0cDovLzEyNy4wLjAuMTo4MDAz");
    assert!(stored["discoveryUrl"].as_str().unwrap().starts_with("rd1:"));
    assert!(!String::from_utf8_lossy(&bytes).contains("https://"));
    let restored: Value = decode_document(&bytes).unwrap();
    assert_eq!(restored, original);
    assert_eq!(encode_document(&restored).unwrap(), bytes);
}

#[test]
fn legacy_missing_and_empty_addresses_remain_compatible() {
    for original in [
        json!({"serverUrl": "http://localhost:8003"}),
        json!({"serverUrl": "http://localhost:8003", "discoveryUrl": null}),
        json!({"serverUrl": "http://localhost:8003", "discoveryUrl": ""}),
    ] {
        let legacy: Value = decode_document(&serde_json::to_vec(&original).unwrap()).unwrap();
        assert_eq!(legacy, original);
        let restored: Value = decode_document(&encode_document(&legacy).unwrap()).unwrap();
        assert_eq!(restored, original);
    }
}

#[test]
fn corrupt_encoded_addresses_are_rejected() {
    for address in [
        "rd1:",
        "rd1:a",
        "rd1:%%%",
        "rd1:_w",
        "rd1:Zh",
        "rd1:aHR0cA==",
    ] {
        let bytes = serde_json::to_vec(&json!({"serverUrl": address})).unwrap();
        assert!(decode_document::<Value>(&bytes).is_err(), "{address}");
    }
}

/// Saved connection settings take precedence over these first-run defaults.
pub const SERVER_URL: &str = if cfg!(debug_assertions) {
    "http://127.0.0.1:8003"
} else {
    "https://192.168.3.30:8003"
};

/// The public discovery service shared by desktop and network-service first-run defaults.
pub const DISCOVERY_URL: &str = "https://39.106.128.14";

pub fn published_address_stamp() -> Option<String> {
    (!cfg!(debug_assertions)).then(|| {
        format!("{SERVER_URL}|{DISCOVERY_URL}")
            .bytes()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    })
}

/// Apply each published address pair once. Debug builds keep their local profile.
pub fn apply_published_addresses(
    applied: &mut Option<String>,
    server: &mut String,
    discovery: &mut Option<String>,
    bound_instance: &mut Option<String>,
) {
    let Some(defaults) = published_address_stamp() else {
        return;
    };
    if applied.as_deref() == Some(defaults.as_str()) {
        return;
    }
    if server != SERVER_URL {
        *bound_instance = None;
    }
    *server = SERVER_URL.into();
    *discovery = Some(DISCOVERY_URL.into());
    *applied = Some(defaults);
}

#[cfg(test)]
mod tests {
    #[test]
    fn build_channel_selects_expected_backend() {
        let expected = if cfg!(debug_assertions) {
            "http://127.0.0.1:8003"
        } else {
            "https://192.168.3.30:8003"
        };
        assert_eq!(super::SERVER_URL, expected);
        assert_eq!(super::DISCOVERY_URL, "https://39.106.128.14");
    }

    #[test]
    fn published_addresses_apply_once_per_pair() {
        let mut stamp = None;
        let mut server = String::from("http://custom.test:8003");
        let mut discovery = Some(String::from("https://custom.test"));
        let mut binding = Some(String::from("previous-instance"));
        super::apply_published_addresses(&mut stamp, &mut server, &mut discovery, &mut binding);
        if cfg!(debug_assertions) {
            assert_eq!(server, "http://custom.test:8003");
            assert!(stamp.is_none());
            return;
        }
        assert_eq!(server, super::SERVER_URL);
        assert_eq!(discovery.as_deref(), Some(super::DISCOVERY_URL));
        assert!(binding.is_none());
        server = "http://manual.test:8003".into();
        discovery = None;
        super::apply_published_addresses(&mut stamp, &mut server, &mut discovery, &mut binding);
        assert_eq!(server, "http://manual.test:8003");
        assert!(discovery.is_none());
        stamp = Some("previous-release-address-pair".into());
        super::apply_published_addresses(&mut stamp, &mut server, &mut discovery, &mut binding);
        assert_eq!(server, super::SERVER_URL);
    }
}

//! `auth/devices-config.ts` has no test file of its own in Node (the cases ride on `http/devices.test.ts`: the `rd`
//! open-redirect refusals, `AWM_DEVICE_ADMIN_IPS` parsing); these cover the pure functions directly.

use super::*;
use std::collections::HashMap;

fn load(env: &[(&str, &str)]) -> Result<DeviceConfig, DeviceConfigError> {
    let map: HashMap<String, String> = env
        .iter()
        .map(|(k, v)| ((*k).into(), (*v).into()))
        .collect();
    load_device_config(&move |k| map.get(k).cloned())
}

#[test]
fn defaults_and_parsing() {
    assert_eq!(load(&[]).unwrap(), DeviceConfig::default());
    let cfg = load(&[
        ("AWM_DEVICE_PORTAL", " AWM.home:8080 "),
        ("AWM_DEVICE_DOMAINS", ".Home, lan,home,,"),
        (
            "AWM_DEVICE_ADMIN_IPS",
            "10.20.0.0/16, 192.168.1.20, ::1, 192.168.1.20/32",
        ),
    ])
    .unwrap();
    assert_eq!(cfg.portal.as_deref(), Some("awm.home:8080"));
    assert_eq!(cfg.domains, ["home", "lan"]);
    assert_eq!(cfg.admin_ip_labels, ["10.20.0.0/16", "192.168.1.20", "::1"]);
    assert_eq!(
        device_config_log_lines(&cfg),
        [
            "devices: portal awm.home:8080, service hosts under *.home, *.lan, approval with auth off only from loopback, 10.20.0.0/16, 192.168.1.20, ::1"
        ]
    );
    assert!(device_config_log_lines(&DeviceConfig::default()).is_empty());
}

#[test]
fn invalid_values_name_the_variable() {
    for (var, val, msg) in [
        (
            "AWM_DEVICE_PORTAL",
            "bad host",
            "Invalid AWM_DEVICE_PORTAL \"bad host\": expected a host or host:port",
        ),
        (
            "AWM_DEVICE_PORTAL",
            "a.home:70000",
            "Invalid AWM_DEVICE_PORTAL \"a.home:70000\": expected a host or host:port",
        ),
        (
            "AWM_DEVICE_PORTAL",
            "a:1:2",
            "Invalid AWM_DEVICE_PORTAL \"a:1:2\": expected a host or host:port",
        ),
        (
            "AWM_DEVICE_DOMAINS",
            "home, no_good",
            "Invalid AWM_DEVICE_DOMAINS entry \"no_good\": expected a domain",
        ),
        (
            "AWM_DEVICE_ADMIN_IPS",
            "10.0.0.1, nope",
            "Invalid AWM_DEVICE_ADMIN_IPS entry \"nope\": expected an IPv4/IPv6 address or CIDR",
        ),
    ] {
        assert_eq!(load(&[(var, val)]).unwrap_err().0, msg);
    }
}

#[test]
fn host_helpers() {
    assert_eq!(
        host_without_port(Some("Cam.home:8080")).as_deref(),
        Some("cam.home")
    );
    assert_eq!(
        host_without_port(Some("[::1]:80")).as_deref(),
        Some("[::1]")
    );
    assert_eq!(host_without_port(Some("  ")), None);
    assert_eq!(host_without_port(None), None);
    let cfg = DeviceConfig::default();
    assert!(is_service_host(&cfg, Some("cam.home"), Some("awm.home")));
    assert!(!is_service_host(
        &cfg,
        Some("awm.home"),
        Some("awm.home:4000")
    ));
    assert!(!is_service_host(&cfg, Some("home"), None));
    assert!(!is_service_host(&cfg, Some("cam.evil.com"), None));
    assert!(!is_service_host(&cfg, None, None));
}

// Ported from http/devices.test.ts "refuses an rd outside the device domains (no open redirect)"
#[test]
fn valid_rd_refuses_everything_but_service_hosts() {
    let cfg = DeviceConfig::default();
    for rd in [
        "http://evil.com/",
        "/relative",
        "javascript:alert(1)",
        "http://user@cam.home/",
        "http://awm.home/",
        "http:cam.home",
        "ftp://cam.home/",
        "http://cam.home:99999/",
        "",
    ] {
        assert_eq!(valid_rd(&cfg, Some(rd), Some("awm.home")), None, "{rd}");
    }
    assert_eq!(valid_rd(&cfg, None, None), None);
    let ok = valid_rd(
        &cfg,
        Some("HTTP://Cam.home:8080/live?x=1#f"),
        Some("awm.home"),
    )
    .unwrap();
    assert_eq!((ok.hostname.as_str(), ok.port), ("cam.home", Some(8080)));
    assert_eq!(ok.href(), "http://cam.home:8080/live?x=1#f");
    assert_eq!(
        valid_rd(&cfg, Some("https://cam.home"), None)
            .unwrap()
            .href(),
        "https://cam.home/"
    );
    assert_eq!(
        valid_rd(&cfg, Some("http://cam.home?a=1"), None)
            .unwrap()
            .href(),
        "http://cam.home/?a=1"
    );
}

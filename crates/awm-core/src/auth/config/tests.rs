//! Ported from `auth/config.test.ts` ("resolveAuth"). The "authLogLines" case belongs to `server.ts`.

use super::*;
use std::collections::HashMap;

const FLAG: &str = "flag-token-0123456789";
const ENV: &str = "env-token-0123456789";
const FILE: &str = "file-token-0123456789";

struct Home(PathBuf);

impl Home {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("awm-auth-{}", nanoid::nanoid!(8)));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn resolve(
    home: &Path,
    hostname: &str,
    token: Option<&str>,
    no_auth: bool,
    env: &[(&str, &str)],
) -> Result<AuthConfig, AuthConfigError> {
    let map: HashMap<String, String> = env
        .iter()
        .map(|(k, v)| ((*k).into(), (*v).into()))
        .collect();
    let get = move |k: &str| map.get(k).cloned();
    resolve_auth(ResolveAuthOptions {
        token,
        no_auth,
        hostname,
        home: Some(home),
        env: &get,
        home_dir: None,
    })
}

fn simple(
    home: &Path,
    hostname: &str,
    env: &[(&str, &str)],
) -> Result<AuthConfig, AuthConfigError> {
    resolve(home, hostname, None, false, env)
}

// Ported from config.test.ts "flag beats env beats file"
#[test]
fn flag_beats_env_beats_file() {
    let h = Home::new();
    std::fs::write(token_file_path(&h.0), format!("{FILE}\n")).unwrap();
    let env = [("AWM_TOKEN", ENV)];
    let flag = resolve(&h.0, "0.0.0.0", Some(FLAG), false, &env).unwrap();
    assert_eq!(
        (flag.token.as_deref(), flag.source),
        (Some(FLAG), AuthSource::Flag)
    );
    let e = simple(&h.0, "0.0.0.0", &env).unwrap();
    assert_eq!((e.token.as_deref(), e.source), (Some(ENV), AuthSource::Env));
    let f = simple(&h.0, "0.0.0.0", &[]).unwrap();
    assert_eq!(
        (f.token.as_deref(), f.source),
        (Some(FILE), AuthSource::File)
    );
    assert_eq!(f.file_path, Some(token_file_path(&h.0)));
    // a blank flag / env falls through
    let blank = resolve(&h.0, "127.0.0.1", Some("  "), false, &[("AWM_TOKEN", "")]).unwrap();
    assert_eq!(blank.source, AuthSource::File);
}

// Ported from config.test.ts "generates and persists a token for a non-loopback bind without one"
#[test]
fn generates_and_persists_a_token_for_a_non_loopback_bind() {
    let h = Home::new();
    let nested = h.0.join("nested");
    let first = simple(&nested, "192.168.1.20", &[]).unwrap();
    assert_eq!(first.source, AuthSource::Generated);
    let token = first.token.clone().unwrap();
    assert_eq!(token.len(), 43);
    assert!(
        token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    );
    assert_eq!(first.file_path, Some(token_file_path(&nested)));
    assert_eq!(
        std::fs::read_to_string(token_file_path(&nested))
            .unwrap()
            .trim(),
        token
    );
    // the next start reuses it
    let again = simple(&nested, "0.0.0.0", &[]).unwrap();
    assert_eq!((again.token, again.source), (Some(token), AuthSource::File));
}

// Ported from config.test.ts "loopback bind without token -> none; --no-auth / AWM_AUTH=off -> disabled"
#[test]
fn loopback_without_token_is_none_and_no_auth_disables() {
    let h = Home::new();
    let none = AuthConfig {
        token: None,
        source: AuthSource::None,
        require_loopback: false,
        file_path: None,
    };
    assert_eq!(simple(&h.0, "127.0.0.1", &[]).unwrap(), none);
    assert!(simple(&h.0, "localhost", &[]).unwrap().token.is_none());
    assert!(!token_file_path(&h.0).exists());
    let disabled = AuthConfig {
        source: AuthSource::Disabled,
        ..none
    };
    assert_eq!(
        resolve(&h.0, "0.0.0.0", Some(FLAG), true, &[]).unwrap(),
        disabled
    );
    assert_eq!(
        simple(&h.0, "0.0.0.0", &[("AWM_AUTH", "off"), ("AWM_TOKEN", ENV)])
            .unwrap()
            .source,
        AuthSource::Disabled
    );
    assert!(!token_file_path(&h.0).exists());
}

// Ported from config.test.ts "AWM_TOKEN_LOOPBACK=1 requires the token on loopback too (and generates one there)"
#[test]
fn token_loopback_requires_the_token_on_loopback() {
    let h = Home::new();
    let cfg = simple(&h.0, "127.0.0.1", &[("AWM_TOKEN_LOOPBACK", "1")]).unwrap();
    assert_eq!(
        (cfg.source, cfg.require_loopback),
        (AuthSource::Generated, true)
    );
    assert!(
        !resolve(&h.0, "0.0.0.0", Some(FLAG), false, &[])
            .unwrap()
            .require_loopback
    );
}

// Ported from config.test.ts "rejects short or non-printable tokens"
#[test]
fn rejects_short_or_non_printable_tokens() {
    let h = Home::new();
    assert!(resolve(&h.0, "0.0.0.0", Some("short"), false, &[]).is_err());
    let e = simple(&h.0, "0.0.0.0", &[("AWM_TOKEN", "has a space in it 123")]).unwrap_err();
    assert!(e.0.contains("printable ASCII"));
    assert!(simple(&h.0, "0.0.0.0", &[("AWM_TOKEN", "zażółć-gęślą-jaźń-1234")]).is_err());
    std::fs::write(token_file_path(&h.0), "tiny").unwrap();
    assert!(
        simple(&h.0, "0.0.0.0", &[])
            .unwrap_err()
            .0
            .contains("too short")
    );
}

// Ported from config.test.ts "awmHome: AWM_HOME, else ~/.awm"
#[test]
fn awm_home_from_env_else_dot_awm() {
    let get = |k: &str| (k == "AWM_HOME").then(|| "/x/h".to_string());
    assert_eq!(awm_home(&get, None), PathBuf::from("/x/h"));
    let none = |_: &str| None;
    assert_eq!(
        awm_home(&none, Some(PathBuf::from("/home/u"))),
        PathBuf::from("/home/u/.awm")
    );
}

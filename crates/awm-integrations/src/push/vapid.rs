//! `push/vapid.ts`: the server's VAPID keys. The file format is Node's (`{"publicKey","privateKey"}`, base64url, the
//! private key the raw 32-byte scalar, the public key the 65-byte uncompressed point), so a file written by either
//! server loads in the other and existing browser subscriptions (bound to the public key) keep working.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use serde_json::Value;
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};

pub const DEFAULT_VAPID_SUBJECT: &str = "mailto:awm@localhost";

/// VAPID key pair (base64url) and the contact the push services see (`mailto:` or `https:`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VapidKeys {
    pub public_key: String,
    pub private_key: String,
    pub subject: String,
}

/// `vapid.json` next to the database (`~/.awm/vapid.json` by default, `/data/vapid.json` in Docker: shared by both
/// colours).
pub fn default_vapid_file(db_path: &str) -> PathBuf {
    // shortcut: `absolute` does not collapse `..` as Node's `path.resolve` does; the file lands in the same directory.
    let abs = std::path::absolute(db_path).unwrap_or_else(|_| PathBuf::from(db_path));
    abs.parent().unwrap_or(Path::new(".")).join("vapid.json")
}

fn invalid(msg: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

fn read_key_file(file: &Path) -> io::Result<(String, String)> {
    let data: Value =
        serde_json::from_str(&fs::read_to_string(file)?).map_err(|e| invalid(e.to_string()))?;
    match (
        data.get("publicKey").and_then(Value::as_str),
        data.get("privateKey").and_then(Value::as_str),
    ) {
        (Some(p), Some(k)) => Ok((p.to_string(), k.to_string())),
        _ => Err(invalid(format!(
            "{} has no publicKey / privateKey",
            file.display()
        ))),
    }
}

/// The server's VAPID keys: env `AWM_VAPID_PUBLIC_KEY` + `AWM_VAPID_PRIVATE_KEY` when both are set, else `file`,
/// generated on first start (mode 0600). Two processes starting at once (blue/green) agree: the file is linked into
/// place exclusively and the loser reads the winner's keys. Subject: env `AWM_VAPID_SUBJECT`, else
/// `mailto:awm@localhost`.
pub fn load_or_create_vapid(
    file: &Path,
    env: &dyn Fn(&str) -> Option<String>,
) -> io::Result<VapidKeys> {
    let subject = env("AWM_VAPID_SUBJECT")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_VAPID_SUBJECT.to_string());
    let keys = |(public_key, private_key): (String, String)| VapidKeys {
        public_key,
        private_key,
        subject: subject.clone(),
    };
    if let (Some(p), Some(k)) = (
        env("AWM_VAPID_PUBLIC_KEY").filter(|v| !v.is_empty()),
        env("AWM_VAPID_PRIVATE_KEY").filter(|v| !v.is_empty()),
    ) {
        return Ok(keys((p.trim().to_string(), k.trim().to_string())));
    }
    match read_key_file(file) {
        Ok(k) => return Ok(keys(k)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let pair = ES256KeyPair::generate();
    let generated = (
        B64.encode(pair.public_key().public_key().to_bytes_uncompressed()),
        B64.encode(pair.to_bytes()),
    );
    fs::create_dir_all(file.parent().unwrap_or(Path::new(".")))?;
    // Written to a temp file, then linked into place: `link` fails when the file exists, so a reader never sees half
    // a file.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{stamp:08x}.tmp", std::process::id()));
    let tmp = PathBuf::from(name);
    write_private(&tmp, &generated)?;
    let linked = fs::hard_link(&tmp, file);
    let _ = fs::remove_file(&tmp);
    match linked {
        Ok(()) => Ok(keys(generated)),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(keys(read_key_file(file)?)),
        Err(e) => Err(e),
    }
}

fn write_private(path: &Path, (public_key, private_key): &(String, String)) -> io::Result<()> {
    let json = serde_json::to_string_pretty(
        &serde_json::json!({ "publicKey": public_key, "privateKey": private_key }),
    )
    .map_err(|e| invalid(e.to_string()))?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    opts.open(path)?.write_all(format!("{json}\n").as_bytes())
}

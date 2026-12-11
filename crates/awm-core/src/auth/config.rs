//! Token configuration of `awm serve` (`auth/config.ts`, CONTRACT "Authentication"). `validate_token` and the error
//! type are those of `crate::config` (the env-only reading of `AWM_TOKEN` there uses them too).
//!
//! Not ported: `authLogLines` (the startup lines; it lives in `server.ts` in Node and its test is in `config.test.ts`).

use crate::config::validate_token;
use crate::net::is_loopback_host;
use crate::services::users::new_token;
use std::path::{Path, PathBuf};

pub use crate::config::ConfigError as AuthConfigError;

/// Where the token came from (`Disabled` = `--no-auth` / `AWM_AUTH=off`, `None` = no token on a loopback bind).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthSource {
    Flag,
    Env,
    File,
    Generated,
    None,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthConfig {
    /// The API token; `None` = no authentication.
    pub token: Option<String>,
    pub source: AuthSource,
    /// Loopback peers need the token too (`AWM_TOKEN_LOOPBACK=1`); by default they are exempt.
    pub require_loopback: bool,
    /// The token file (`$AWM_HOME/token`) that was read or written, else `None`.
    pub file_path: Option<PathBuf>,
}

impl AuthConfig {
    /// No authentication at all (`AUTH_OFF`, the default of `createApp`).
    pub fn off() -> Self {
        Self {
            token: None,
            source: AuthSource::None,
            require_loopback: false,
            file_path: None,
        }
    }
}

/// `$AWM_HOME` (through `env`), default `~/.awm` (`home_dir` = `~`).
pub fn awm_home(env: &dyn Fn(&str) -> Option<String>, home_dir: Option<PathBuf>) -> PathBuf {
    match env("AWM_HOME").filter(|h| !h.is_empty()) {
        Some(h) => PathBuf::from(h),
        None => home_dir.unwrap_or_default().join(".awm"),
    }
}

/// `$AWM_HOME/token`.
pub fn token_file_path(home: &Path) -> PathBuf {
    home.join("token")
}

/// A new random token: 32 bytes, base64url (43 characters).
pub fn generate_token() -> String {
    new_token()
}

/// The trimmed content of the token file, or `None` when it is missing or blank.
pub fn read_token_file(file: &Path) -> std::io::Result<Option<String>> {
    if !file.exists() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(file)?;
    let text = text.trim();
    Ok((!text.is_empty()).then(|| text.to_string()))
}

/// Writes the token file (mode 0600 where the platform has modes).
pub fn write_token_file(file: &Path, token: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(file, format!("{token}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // best effort (foreign owner)
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub struct ResolveAuthOptions<'a> {
    /// `--token <t>`.
    pub token: Option<&'a str>,
    /// `--no-auth`.
    pub no_auth: bool,
    /// Bind address: a non-loopback bind without a token generates one.
    pub hostname: &'a str,
    /// `$AWM_HOME` override (default from `env`).
    pub home: Option<&'a Path>,
    pub env: &'a dyn Fn(&str) -> Option<String>,
    /// `~` for the default home.
    pub home_dir: Option<PathBuf>,
}

fn io_err(file: &Path, e: std::io::Error) -> AuthConfigError {
    AuthConfigError(format!(
        "Cannot read or write the token file {}: {e}",
        file.display()
    ))
}

/// Token configuration of `awm serve`. Precedence: `--no-auth` / `AWM_AUTH=off` -> disabled; `--token`; `AWM_TOKEN`;
/// the `$AWM_HOME/token` file. Without any, a non-loopback bind (or `AWM_TOKEN_LOOPBACK=1`) generates a token and
/// saves it to the file; a loopback bind runs without one.
pub fn resolve_auth(opts: ResolveAuthOptions<'_>) -> Result<AuthConfig, AuthConfigError> {
    let env = opts.env;
    let require_loopback = env("AWM_TOKEN_LOOPBACK").as_deref() == Some("1");
    let make = |token: Option<String>, source, require_loopback, file_path| AuthConfig {
        token,
        source,
        require_loopback,
        file_path,
    };
    let auth_off = env("AWM_AUTH").is_some_and(|v| v.trim().eq_ignore_ascii_case("off"));
    if opts.no_auth || auth_off {
        return Ok(make(None, AuthSource::Disabled, false, None));
    }
    let blank = |v: Option<&str>| {
        v.map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    if let Some(flag) = blank(opts.token) {
        let t = validate_token(&flag, "--token")?;
        return Ok(make(Some(t), AuthSource::Flag, require_loopback, None));
    }
    if let Some(e) = blank(env("AWM_TOKEN").as_deref()) {
        let t = validate_token(&e, "AWM_TOKEN")?;
        return Ok(make(Some(t), AuthSource::Env, require_loopback, None));
    }
    let home = opts
        .home
        .map_or_else(|| awm_home(env, opts.home_dir.clone()), Path::to_path_buf);
    let file = token_file_path(&home);
    if let Some(t) = read_token_file(&file).map_err(|e| io_err(&file, e))? {
        let t = validate_token(&t, &file.display().to_string())?;
        return Ok(make(
            Some(t),
            AuthSource::File,
            require_loopback,
            Some(file),
        ));
    }
    if is_loopback_host(opts.hostname) && !require_loopback {
        return Ok(make(None, AuthSource::None, require_loopback, None));
    }
    let token = generate_token();
    write_token_file(&file, &token).map_err(|e| io_err(&file, e))?;
    Ok(make(
        Some(token),
        AuthSource::Generated,
        require_loopback,
        Some(file),
    ))
}

#[cfg(test)]
mod tests;

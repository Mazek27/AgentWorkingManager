//! `mail/config.ts`: mail settings from the environment (pure). A bad value names the variable but never echoes the
//! URL or the password.

pub const DEFAULT_MAIL_FROM: &str = "AWM <awm@localhost>";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailConfig {
    pub host: String,
    pub port: u16,
    /// `smtps://`: TLS from the first byte. `smtp://` upgrades with STARTTLS when the server offers it.
    pub secure: bool,
    pub user: Option<String>,
    pub pass: Option<String>,
    pub from: String,
}

/// `decodeURIComponent`: `%XX` sequences that form valid UTF-8, else an error.
fn decode(s: &str) -> Result<String, String> {
    let bad = || "AWM_SMTP_URL: user or password has invalid percent-encoding".to_string();
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or_else(bad)?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| bad())?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| bad())
}

/// Unset or empty `AWM_SMTP_URL` = `Ok(None)` (mail off).
pub fn parse_mail_config(
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Option<MailConfig>, String> {
    let raw = env("AWM_SMTP_URL").unwrap_or_default();
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let url = url::Url::parse(raw).map_err(|e| match e {
        url::ParseError::InvalidPort => "AWM_SMTP_URL has an invalid port".to_string(),
        _ => "AWM_SMTP_URL is not a valid URL (expected smtp://user:pass@host:587 or smtps://...)"
            .to_string(),
    })?;
    let secure = url.scheme() == "smtps";
    if !secure && url.scheme() != "smtp" {
        return Err("AWM_SMTP_URL must use smtp:// or smtps://".into());
    }
    let host = match url.host_str() {
        Some(h) if !h.is_empty() => h.to_string(),
        _ => return Err("AWM_SMTP_URL has no host".into()),
    };
    let port = match url.port() {
        Some(0) => return Err("AWM_SMTP_URL has an invalid port".into()),
        Some(p) => p,
        None if secure => 465,
        None => 587,
    };
    let user = Some(url.username())
        .filter(|u| !u.is_empty())
        .map(decode)
        .transpose()?;
    let pass = url
        .password()
        .filter(|p| !p.is_empty())
        .map(decode)
        .transpose()?;
    let from = env("AWM_MAIL_FROM")
        .map(|f| f.trim().to_string())
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| DEFAULT_MAIL_FROM.to_string());
    if from.contains(['\r', '\n']) {
        return Err("AWM_MAIL_FROM must be a single line".into());
    }
    Ok(Some(MailConfig {
        host,
        port,
        secure,
        user,
        pass,
        from,
    }))
}

/// `host:port`, safe to log and show (no credentials).
pub fn redacted_summary(cfg: &MailConfig) -> String {
    format!("{}:{}", cfg.host, cfg.port)
}

//! Cookies the way Hono writes and reads them (`hono/cookie`): the value is `encodeURIComponent`-ed, attributes come in
//! the order `Max-Age; Path; HttpOnly; Secure; SameSite`.

use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::Response;

/// JS `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The value of cookie `name` (first match; quotes stripped, percent-decoded when valid).
pub fn get_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    if !raw.contains(name) {
        return None;
    }
    for pair in raw.split(';') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        if k.trim() != name {
            continue;
        }
        let mut v = v.trim();
        if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
            v = &v[1..v.len() - 1];
        }
        return Some(if v.contains('%') {
            crate::validate::percent_decode(v, false)
        } else {
            v.to_string()
        });
    }
    None
}

/// Attributes of a `Set-Cookie` (`setCookie` options of Hono).
pub struct CookieOpts {
    pub max_age: Option<u64>,
    pub path: &'static str,
    pub http_only: bool,
    pub secure: bool,
    pub same_site: Option<&'static str>,
}

/// `name=value; Max-Age=..; Path=..; HttpOnly; Secure; SameSite=..`.
pub fn serialize(name: &str, value: &str, o: &CookieOpts) -> String {
    let mut c = format!("{name}={}", encode_uri_component(value));
    if let Some(m) = o.max_age {
        c.push_str(&format!("; Max-Age={m}"));
    }
    c.push_str(&format!("; Path={}", o.path));
    if o.http_only {
        c.push_str("; HttpOnly");
    }
    if o.secure {
        c.push_str("; Secure");
    }
    if let Some(s) = o.same_site {
        c.push_str(&format!("; SameSite={s}"));
    }
    c
}

/// Appends a `Set-Cookie` header.
pub fn set_cookie(res: &mut Response, name: &str, value: &str, o: &CookieOpts) {
    if let Ok(v) = HeaderValue::from_str(&serialize(name, value, o)) {
        res.headers_mut().append(header::SET_COOKIE, v);
    }
}

/// `deleteCookie(c, name, { path, secure })`: an empty value with `Max-Age=0`.
pub fn delete_cookie(res: &mut Response, name: &str, path: &'static str, secure: bool) {
    let o = CookieOpts {
        max_age: Some(0),
        path,
        http_only: false,
        secure,
        same_site: None,
    };
    set_cookie(res, name, "", &o);
}

/// Minimal HTML escaping for the device pages.
pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_roundtrip_like_hono() {
        let o = CookieOpts {
            max_age: Some(60),
            path: "/api",
            http_only: true,
            secure: true,
            same_site: Some("Strict"),
        };
        assert_eq!(
            serialize("awm_token", "a b/c", &o),
            "awm_token=a%20b%2Fc; Max-Age=60; Path=/api; HttpOnly; Secure; SameSite=Strict"
        );
        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            HeaderValue::from_static("x=1; awm_token=a%20b%2Fc; y=2"),
        );
        assert_eq!(get_cookie(&h, "awm_token").as_deref(), Some("a b/c"));
        assert_eq!(get_cookie(&h, "nope"), None);
    }
}

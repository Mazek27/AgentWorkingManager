//! The web UI (`serveStatic` of `app.ts`): files of the web build, the SPA fallback to `index.html` for every other
//! `GET`, and the "UI not built" page. `/.well-known/*`, `/api`, `/mcp`, `/metrics` and `/__awm` are never the SPA.
//!
//! shortcut: no `Range` requests (the UI is small files read whole), no precompressed variants (Node does not serve them
//! either: `precompressed` is off); revisit if a media file is ever served.

use crate::AppState;
use crate::devices::DEVICE_CALLBACK_PREFIX;
use crate::errors::not_found;
use crate::is_api_path;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use chrono::{DateTime, Utc};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const UI_MISSING_HTML: &str = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>AWM</title></head>\n<body style=\"font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem\">\n<h1>AWM server is running</h1>\n<p>The web UI has not been built yet. Run <code>pnpm build</code> and reload this page.</p>\n<p>The REST API is available under <code>/api</code> and the MCP endpoint at <code>/mcp</code>.</p>\n</body></html>";

/// Location of the built web UI: `AWM_STATIC_DIR`, else the first of `web/` next to the executable (a release archive),
/// `packages/web/dist` of the checkout the executable was built in (`target/<profile>/awm`) or of the working
/// directory, and `../web/dist` that has an `index.html`; `None` = the "UI not built" page.
pub fn default_static_dir(get: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(d) = get("AWM_STATIC_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    let exe = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    let candidates = [
        exe.as_ref().map(|e| e.join("web")),
        exe.as_ref().map(|e| e.join("../../packages/web/dist")),
        cwd.as_ref().map(|c| c.join("packages/web/dist")),
        cwd.as_ref().map(|c| c.join("../web/dist")),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|p| p.join("index.html").is_file())
}

/// Paths the static handler never answers (an unknown one is the JSON 404).
pub fn is_reserved(p: &str) -> bool {
    is_api_path(p)
        || p == "/mcp"
        || p.starts_with("/mcp/")
        || p == "/metrics"
        || p == DEVICE_CALLBACK_PREFIX
        || p.starts_with(&format!("{DEVICE_CALLBACK_PREFIX}/"))
        || p == "/.well-known"
        || p.starts_with("/.well-known/")
}

/// `getMimeType` of Hono (`hono/utils/mime`).
pub fn mime_of(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "aac" => "audio/aac",
        "avi" => "video/x-msvideo",
        "avif" => "image/avif",
        "av1" => "video/av1",
        "bin" => "application/octet-stream",
        "bmp" => "image/bmp",
        "css" => "text/css; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "eot" => "application/vnd.ms-fontobject",
        "epub" => "application/epub+zip",
        "gif" => "image/gif",
        "gz" => "application/gzip",
        "htm" | "html" => "text/html; charset=utf-8",
        "ico" => "image/x-icon",
        "ics" => "text/calendar; charset=utf-8",
        "jpeg" | "jpg" => "image/jpeg",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "jsonld" => "application/ld+json",
        "mid" | "midi" => "audio/x-midi",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "mpeg" => "video/mpeg",
        "oga" => "audio/ogg",
        "ogv" => "video/ogg",
        "ogx" => "application/ogg",
        "opus" => "audio/opus",
        "otf" => "font/otf",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "rtf" => "application/rtf",
        "svg" => "image/svg+xml; charset=utf-8",
        "tif" | "tiff" => "image/tiff",
        "ts" => "video/mp2t",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        "webm" => "video/webm",
        "weba" => "audio/webm",
        "webmanifest" => "application/manifest+json",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "xhtml" => "application/xhtml+xml; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "zip" => "application/zip",
        "3gp" => "video/3gpp",
        "3g2" => "video/3gpp2",
        "gltf" => "model/gltf+json",
        "glb" => "model/gltf-binary",
        _ => "application/octet-stream",
    }
}

/// The file under `root` that a request path names, or `None`: a `%` in the path, a `.` / `..` segment, a doubled slash
/// or a backslash never match (the Node `serveStatic` refuses the same). A directory serves its `index.html`.
pub async fn resolve(root: &Path, req_path: &str) -> Option<PathBuf> {
    if req_path.contains(['%', '\\']) || req_path.contains("//") {
        return None;
    }
    let rel = req_path.trim_start_matches('/');
    let mut path = root.to_path_buf();
    for seg in rel.split('/') {
        if seg == "." || seg == ".." {
            return None;
        }
        if !seg.is_empty() {
            path.push(seg);
        }
    }
    let meta = tokio::fs::metadata(&path).await.ok()?;
    if meta.is_dir() {
        path.push("index.html");
        tokio::fs::metadata(&path)
            .await
            .ok()
            .filter(|m| m.is_file())?;
    }
    Some(path)
}

async fn file_response(path: &Path, head: bool) -> Option<Response> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    let bytes = if head {
        Vec::new()
    } else {
        tokio::fs::read(path).await.ok()?
    };
    let mut res = (StatusCode::OK, bytes).into_response();
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(mime_of(&path.to_string_lossy())),
    );
    if let Ok(m) = meta.modified() {
        let t: DateTime<Utc> = m.into();
        if let Ok(v) = HeaderValue::from_str(&t.format("%a, %d %b %Y %H:%M:%S GMT").to_string()) {
            h.insert(header::LAST_MODIFIED, v);
        }
    }
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(meta.len()));
    Some(res)
}

/// A file of the build, else (`GET` / `HEAD`) the SPA; without a build the "not built" page at `/` and the JSON 404
/// elsewhere. Never called for a [`is_reserved`] path except by the device connect page, which wants the SPA.
pub async fn serve(app: &AppState, method: &Method, path: &str) -> Response {
    let head = *method == Method::HEAD;
    if !matches!(*method, Method::GET | Method::HEAD) {
        return not_found().into_response();
    }
    let Some(root) = app
        .static_dir
        .as_deref()
        .filter(|r| r.join("index.html").is_file())
    else {
        return if path == "/" {
            Html(UI_MISSING_HTML).into_response()
        } else {
            not_found().into_response()
        };
    };
    if let Some(file) = resolve(root, path).await
        && let Some(mut r) = file_response(&file, head).await
    {
        // Vite puts a content hash in the names under /assets/: a changed file is another URL.
        if path.starts_with("/assets/") {
            r.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            );
        }
        return r;
    }
    file_response(&root.join("index.html"), head)
        .await
        .unwrap_or_else(|| not_found().into_response())
}

/// The router fallback: static files and SPA for a non-reserved path, the JSON 404 otherwise; `/sw.js` is re-checked on
/// every navigation so a deploy reaches open tabs (CONTRACT "Web Push").
pub async fn fallback(State(app): State<Arc<AppState>>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let mut res = if is_reserved(&path) {
        not_found().into_response()
    } else {
        serve(&app, req.method(), &path).await
    };
    if path == "/sw.js" {
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_paths_are_never_the_spa() {
        for p in [
            "/api",
            "/api/x",
            "/mcp",
            "/mcp/x",
            "/metrics",
            "/__awm",
            "/__awm/callback",
            "/.well-known",
            "/.well-known/x",
        ] {
            assert!(is_reserved(p), "{p}");
        }
        for p in ["/", "/apix", "/metricsx", "/tasks/1", "/devices/connect"] {
            assert!(!is_reserved(p), "{p}");
        }
    }

    #[test]
    fn mime_types_follow_hono() {
        assert_eq!(mime_of("/a/app.js"), "text/javascript; charset=utf-8");
        assert_eq!(mime_of("/index.html"), "text/html; charset=utf-8");
        assert_eq!(mime_of("/x.PNG"), "image/png");
        assert_eq!(mime_of("/LICENSE"), "application/octet-stream");
    }

    #[tokio::test]
    async fn resolve_refuses_traversal_and_serves_the_index_of_a_directory() {
        let dir = std::env::temp_dir().join(format!("awm-static-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<html>").unwrap();
        std::fs::write(dir.join("assets/a.js"), "1").unwrap();
        assert_eq!(resolve(&dir, "/").await, Some(dir.join("index.html")));
        assert_eq!(
            resolve(&dir, "/assets/a.js").await,
            Some(dir.join("assets/a.js"))
        );
        assert_eq!(resolve(&dir, "/assets/missing.js").await, None);
        for bad in [
            "/../secret",
            "/assets/../index.html",
            "/a%2e%2e/x",
            "//assets/a.js",
            "/assets\\a.js",
        ] {
            assert_eq!(resolve(&dir, bad).await, None, "{bad}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

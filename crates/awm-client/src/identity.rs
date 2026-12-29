//! Which AWM project a directory belongs to: git's main checkout, its origin remote, `.claude/awm.json`.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex, PoisonError, mpsc};
use std::time::{Duration, Instant};

use regex_lite::Regex;
use serde_json::Value;

use crate::js;
use crate::settings::read_repo_settings;

const GIT_TIMEOUT: Duration = Duration::from_millis(1500);
/// `maxBuffer` of Node's execFileSync: more output is a failure.
const GIT_OUTPUT_MAX: u64 = 1024 * 1024;

fn is_sep(c: char) -> bool {
    c == '/' || c == '\\'
}

/// Folder name of a path (`/` and `\` both separate).
pub fn project_name_from_cwd(cwd: &str) -> &str {
    cwd.split(is_sep).rfind(|p| !p.is_empty()).unwrap_or("")
}

/// The trimmed project name when it has 1..100 chars.
pub fn valid_project_name(v: &Value) -> Option<String> {
    let s = js::trim(v.as_str()?);
    (1..=100).contains(&js::len(s)).then(|| s.to_owned())
}

fn has_drive(p: &str) -> bool {
    matches!(p.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic())
}

/// A path for comparison: `/`, no trailing separator, lower case on Windows-like paths.
pub fn normalize_path(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.trim_end_matches('/');
    if has_drive(s) || cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_owned()
    }
}

fn is_absolute(p: &str) -> bool {
    let rest = if has_drive(p) { &p[2..] } else { p };
    rest.starts_with(is_sep)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Identity {
    pub name: String,
    pub root_path: String,
    /// The canonical origin remote.
    pub repo_url: Option<String>,
    /// The name comes from `.claude/awm.json`: `find_project` matches by it only.
    pub from_settings: bool,
}

/// The repository's main checkout from the output of `git rev-parse --path-format=absolute --git-common-dir
/// --show-toplevel`, so linked worktrees share its project; a bare `foo.git` is `foo`; another common dir (a
/// submodule's) gives the top level. `None` when the output is not absolute paths (git before 2.31).
pub fn identity_from_git(output: &str) -> Option<Identity> {
    let mut lines = output
        .split('\n')
        .map(|l| js::trim(l).trim_end_matches(is_sep))
        .filter(|l| !l.is_empty());
    let common = lines.next().filter(|p| is_absolute(p))?;
    let top = lines.next().unwrap_or("");
    let last = project_name_from_cwd(common);
    let bare = last
        .len()
        .checked_sub(4)
        .and_then(|at| last.split_at_checked(at))
        .filter(|(name, ext)| !name.is_empty() && ext.eq_ignore_ascii_case(".git"));
    let (name, root) = if last == ".git" {
        let root = common
            .strip_suffix(last)
            .unwrap_or(common)
            .trim_end_matches(is_sep);
        (project_name_from_cwd(root), root)
    } else if let Some((name, _)) = bare {
        (name, common)
    } else if is_absolute(top) {
        (project_name_from_cwd(top), top)
    } else {
        ("", "")
    };
    (!name.is_empty()).then(|| Identity {
        name: name.to_owned(),
        root_path: root.to_owned(),
        repo_url: None,
        from_settings: false,
    })
}

/// stdout of `git -C <cwd> <args>`, `None` on any failure or after 1.5 s. The output is read on its own thread: a
/// grandchild that outlives git can hold the pipe open.
pub(crate) fn git(cwd: &str, args: &[&str]) -> Option<String> {
    git_within(cwd, args, GIT_TIMEOUT)
}

/// `git` for calls that only read: the config of the folder it runs in must not start a program (as the server's
/// `branch_check.rs`), and no index refresh is written. The original passes none of this. Clean and process filters
/// still run: hooks run only in a folder the user has trusted.
pub(crate) fn read_only_git() -> Command {
    let mut command = Command::new("git");
    command
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .env("GIT_OPTIONAL_LOCKS", "0");
    command
}

/// [`git`] with its own time limit.
pub(crate) fn git_within(cwd: &str, args: &[&str], timeout: Duration) -> Option<String> {
    if cwd.is_empty() {
        return None;
    }
    let mut command = read_only_git();
    command.args(["-C", cwd]).args(args);
    run_within(command, timeout)
}

/// The stdout of `command` (stdin and stderr closed, no console window), `None` on any failure or after `timeout`.
pub(crate) fn run_within(mut command: Command, timeout: Duration) -> Option<String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // CREATE_NO_WINDOW
    let until = Instant::now() + timeout;
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let read = stdout.take(GIT_OUTPUT_MAX + 1).read_to_end(&mut out);
        let _ = tx.send(read.map(|_| out));
    });
    let out = rx
        .recv_timeout(timeout)
        .ok()
        .and_then(Result::ok)
        .filter(|out| out.len() as u64 <= GIT_OUTPUT_MAX);
    if out.is_some() {
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    return out
                        .filter(|_| status.success())
                        .map(|o| String::from_utf8_lossy(&o).into_owned());
                }
                Ok(None) if Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                _ => break,
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

/// The rev-parse output for `identity_from_git`, `''` on any failure.
pub fn git_rev_parse(cwd: &str) -> String {
    git(
        cwd,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--show-toplevel",
        ],
    )
    .unwrap_or_default()
}

/// `git remote get-url origin`, `''` on any failure.
pub fn git_origin_url(cwd: &str) -> String {
    git(cwd, &["remote", "get-url", "origin"])
        .map(|o| js::trim(&o).to_owned())
        .unwrap_or_default()
}

fn canonical_repo_path(raw: &str) -> Option<String> {
    if raw.contains(|c| js::is_space(c) || c == '\\') {
        return None;
    }
    let mut segments: Vec<&str> = raw.split('/').filter(|s| !s.is_empty()).collect();
    let last = segments.pop()?;
    let last = match last
        .len()
        .checked_sub(4)
        .and_then(|at| last.split_at_checked(at))
    {
        Some((name, ext)) if ext.eq_ignore_ascii_case(".git") => name,
        _ => last,
    };
    if !last.is_empty() {
        segments.push(last);
    }
    if segments.is_empty() || segments.iter().any(|s| matches!(*s, "." | "..")) {
        return None;
    }
    Some(segments.join("/"))
}

/// Canonical form of a git remote URL: `https://<host>/<path>`, without userinfo, port, query and `.git`; `None` for
/// an empty, unparseable or local remote. Same rules as packages/shared/src/repoUrl.ts (repoUrl.cases.json).
pub fn canonical_repo_url(raw: &str) -> Option<String> {
    static URL_FORM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^([A-Za-z][A-Za-z0-9+.-]*)://(?:[^/?#]*@)?([^/?#:@]+)(?::[0-9]*)?(/[^?#]*)?",
            "(?:[?#][^\r\n\u{2028}\u{2029}]*)?$"
        ))
        .expect("valid regex")
    });
    // `[^...]` holds JavaScript's `\s`; a path with white space is refused later.
    static SCP_FORM: LazyLock<Regex> = LazyLock::new(|| {
        let space =
            "\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
        Regex::new(&format!("^(?:[^@/{space}]+@)?([^:/{space}@]+):((?s:.+))$"))
            .expect("valid regex")
    });
    static HOST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$")
            .expect("valid regex")
    });
    let s = js::trim(raw);
    let group = |c: &regex_lite::Captures<'_>, i| {
        c.get(i)
            .map_or("", |m: regex_lite::Match<'_>| &s[m.range()])
    };
    let (host, path) = if let Some(url) = URL_FORM.captures(s) {
        let scheme = group(&url, 1).to_lowercase();
        if !["https", "http", "ssh", "git+ssh", "ssh+git", "git"].contains(&scheme.as_str()) {
            return None;
        }
        (group(&url, 2), group(&url, 3))
    } else if !s.contains("://") {
        let scp = SCP_FORM.captures(s)?;
        let host = group(&scp, 1);
        if !host.contains('.') && host.to_lowercase() != "localhost" {
            return None;
        }
        (host, group(&scp, 2))
    } else {
        return None;
    };
    let host = host.to_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    if !HOST.is_match(host) {
        return None;
    }
    let host = if host == "www.github.com" {
        "github.com"
    } else {
        host
    };
    Some(format!("https://{host}/{}", canonical_repo_path(path)?))
}

/// True when both remotes canonicalise and match case-insensitively.
pub fn same_repo_url(a: &str, b: &str) -> bool {
    match (canonical_repo_url(a), canonical_repo_url(b)) {
        (Some(a), Some(b)) => a.to_lowercase() == b.to_lowercase(),
        _ => false,
    }
}

/// The AWM project of a directory: its repository's main checkout, else the folder itself; named by `project` in
/// `.claude/awm.json` when set. Cached per cwd for the life of the process.
pub fn project_identity(cwd: &str) -> Identity {
    static CACHE: LazyLock<Mutex<HashMap<String, Identity>>> = LazyLock::new(Mutex::default);
    let mut cache = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(identity) = cache.get(cwd) {
        return identity.clone();
    }
    let mut identity = identity_from_git(&git_rev_parse(cwd)).unwrap_or_else(|| Identity {
        name: project_name_from_cwd(cwd).to_owned(),
        root_path: cwd.to_owned(),
        repo_url: None,
        from_settings: false,
    });
    identity.repo_url = canonical_repo_url(&git_origin_url(cwd));
    if let Some(name) = valid_project_name(js::get(&read_repo_settings(cwd), "project")) {
        identity.name = name;
        identity.from_settings = true;
    }
    cache.insert(cwd.to_owned(), identity.clone());
    identity
}

/// The project of `projects` (GET /api/projects) a session works in: by origin remote, else by name, else by root
/// path. A name from `.claude/awm.json` matches by name only.
pub fn find_project<'a>(projects: &'a Value, identity: &Identity, cwd: &str) -> Option<&'a Value> {
    let list = projects.as_array()?;
    let by_remote = || {
        let url = identity.repo_url.as_deref()?;
        list.iter()
            .find(|p| p["repoUrl"].as_str().is_some_and(|u| same_repo_url(u, url)))
    };
    let by_name = || {
        let name = identity.name.to_lowercase();
        list.iter().find(|p| {
            !name.is_empty() && js::text(&p["name"]).is_some_and(|n| n.to_lowercase() == name)
        })
    };
    let by_path = || {
        let paths = [normalize_path(&identity.root_path), normalize_path(cwd)];
        let known = |root: &Value| {
            let root = root.as_str().map(normalize_path).unwrap_or_default();
            !root.is_empty() && paths.contains(&root)
        };
        list.iter().find(|p| {
            known(&p["rootPath"])
                || p["rootPaths"]
                    .as_array()
                    .is_some_and(|r| r.iter().any(known))
        })
    };
    if identity.from_settings {
        return by_name();
    }
    by_remote().or_else(by_name).or_else(by_path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A repository's `core.fsmonitor` names a program: git starts it, the client's calls do not.
    #[test]
    fn a_repo_config_starts_no_program() {
        let dir = std::env::temp_dir().join(format!("awm-client-git-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_str().unwrap();
        let ran = dir.join("ran");
        let plain = |args: &[&str]| {
            let out = Command::new("git").args(["-C", cwd]).args(args).output();
            assert!(out.unwrap().status.success());
        };
        plain(&["init", "-q"]);
        plain(&[
            "config",
            "core.fsmonitor",
            &format!("touch '{}' #", ran.display()),
        ]);
        std::fs::write(dir.join("a"), "").unwrap();
        plain(&["status", "--porcelain"]);
        assert!(ran.exists(), "plain git runs it");
        std::fs::remove_file(&ran).unwrap();

        assert_eq!(git(cwd, &["status", "--porcelain"]).unwrap(), "?? a\n");
        assert!(crate::gates::git(&["status", "--porcelain"], cwd).is_ok());
        assert!(!ran.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

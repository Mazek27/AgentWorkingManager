//! The repo-owned notes appended to delegation briefs (`plugin/scripts/lib/repo-brief.mjs`): `.claude/awm-brief.md`,
//! or the file named by `briefFile` in `.claude/awm.json`.

use std::io::ErrorKind;
use std::path::{Component, Path};

use crate::settings::read_repo_settings;
use crate::{cli, gates, git, js, paths};

const REPO_BRIEF_FILE: &str = ".claude/awm-brief.md";
pub const REPO_BRIEF_MAX_CHARS: usize = 3000;

/// `err.message` of a failed Node `fs` call, for the errors a repository can produce.
fn fs_error(err: &std::io::Error, call: &str, path: &Path) -> String {
    let code = match err.kind() {
        ErrorKind::PermissionDenied => "EACCES: permission denied",
        ErrorKind::NotADirectory => "ENOTDIR: not a directory",
        _ => return err.to_string(),
    };
    format!("{code}, {call} '{}'", path.display())
}

/// The text of the notes file, only when it is a tracked `.md` file of the repository outside `.git/`, all checked
/// after symlinks. `Ok(None)` = there is no such file.
fn read_notes(root: &str, path: &Path) -> Result<Option<String>, String> {
    let resolve = |p: &Path, call: &str| match std::fs::canonicalize(p) {
        Ok(real) => Ok(Some(real)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(fs_error(&e, call, p)),
    };
    let Some(real) = resolve(path, "lstat")? else {
        return Ok(None);
    };
    let Some(real_root) = resolve(Path::new(root), "lstat")? else {
        return Ok(None);
    };
    let outside = || "it is outside the repository".to_owned();
    let inside = real.strip_prefix(&real_root).map_err(|_| outside())?;
    let parts: Vec<_> = inside
        .components()
        .map(|c| match c {
            Component::Normal(part) => Ok(part),
            _ => Err(outside()),
        })
        .collect::<Result<_, _>>()?;
    if parts.iter().any(|p| p.eq_ignore_ascii_case(".git")) {
        return Err("it is under .git/".to_owned());
    }
    let md = parts.last().is_some_and(|name| {
        let name = name.as_encoded_bytes();
        name.len() >= 3 && name[name.len() - 3..].eq_ignore_ascii_case(b".md")
    });
    if !md {
        return Err("it is not a .md file".to_owned());
    }
    // A FIFO or device would block the read.
    match std::fs::metadata(&real) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Err("it is not a regular file".to_owned()),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(fs_error(&e, "stat", &real)),
    }
    let untracked = || "it is not tracked by git".to_owned();
    // A name that is not UTF-8 would be checked in git under another spelling than the one read.
    let names: Option<Vec<&str>> = parts.iter().map(|p| p.to_str()).collect();
    let spec = format!(":(literal){}", names.ok_or_else(untracked)?.join("/"));
    gates::git(&["ls-files", "--error-unmatch", "--", &spec], root).map_err(|_| untracked())?;
    match std::fs::read(&real) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(fs_error(&e, "open", &real)),
    }
}

/// The section's text from the file's content; `''` for an empty file.
fn section(name: &str, text: &str) -> String {
    let text = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n");
    let mut text = js::trim(&text).to_owned();
    if text.is_empty() {
        return String::new();
    }
    if js::len(&text) > REPO_BRIEF_MAX_CHARS {
        // A surrogate pair over the limit is dropped whole.
        let mut units = 0;
        let head: String = text
            .chars()
            .take_while(|c| {
                units += c.len_utf16();
                units <= REPO_BRIEF_MAX_CHARS
            })
            .collect();
        text =
            format!("{head}\n[cut at {REPO_BRIEF_MAX_CHARS} characters: read {name} for the rest]");
    }
    format!("## Repository notes ({name})\n\n{text}")
}

/// The `## Repository notes (<file>)` section of the repository around the working directory, or `''`. A file that
/// is refused is named on stderr.
pub fn repo_brief() -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    let Some(root) = git::repo_root(&cwd.to_string_lossy()) else {
        return String::new();
    };
    let settings = read_repo_settings(&root);
    let file = js::get(&settings, "briefFile")
        .as_str()
        .map(js::trim)
        .filter(|f| !f.is_empty())
        .unwrap_or(REPO_BRIEF_FILE);
    // `resolve(root, file)`.
    let path = if Path::new(file).is_absolute() {
        js::join(&[file])
    } else {
        js::join(&[&root, file])
    };
    let path = path.trim_end_matches(std::path::is_separator);
    let name = paths::relative(&root, path);
    match read_notes(&root, Path::new(path)) {
        Ok(Some(text)) => section(&name, &text),
        Ok(None) => String::new(),
        Err(why) => {
            cli::err(&format!("awm: repository notes {name} skipped: {why}\n"));
            String::new()
        }
    }
}

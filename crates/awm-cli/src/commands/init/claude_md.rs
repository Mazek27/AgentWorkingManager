//! The AWM block of a CLAUDE.md (`cli/init.ts`: `inspectBlock`, `upsertBlock`, `removeBlock`). The block text is the
//! generated `awm-core` protocol text, so it is the Node one byte for byte.

use awm_core::PROTOCOL_VERSION;
use awm_core::services::protocol::CLAUDE_MD_BLOCK;
use regex::Regex;
use std::sync::LazyLock;

pub const CLAUDE_MD_END: &str = "<!-- awm:end -->";

/// Any AWM start marker; group 1 is the protocol version (absent for the legacy unversioned marker = 0).
static START_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<!-- awm:start(?:\s+protocol=(\d+))?\s*-->").unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockState {
    Missing,
    Current,
    Outdated,
    Modified,
    Newer,
    Corrupt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockInspection {
    pub state: BlockState,
    /// Protocol version of the start marker (0 = legacy marker).
    pub version: Option<i64>,
    pub reason: Option<String>,
    /// Byte offsets of the block (start marker to end of end marker) in the LF-normalised text.
    pub range: Option<(usize, usize)>,
}

impl BlockInspection {
    fn plain(state: BlockState) -> Self {
        Self {
            state,
            version: None,
            reason: None,
            range: None,
        }
    }
}

/// `awm init` refused to touch a file; `exit_code` is 2.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitRefused(pub String);

fn to_lf(s: &str) -> String {
    s.replace("\r\n", "\n")
}

pub fn is_blank(s: &str) -> bool {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .is_empty()
}

fn trim_end_js(s: &str) -> &str {
    s.trim_end_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Locates and classifies the AWM block (None = no file). CRLF is compared as LF.
pub fn inspect_block(content: Option<&str>) -> BlockInspection {
    let Some(content) = content else {
        return BlockInspection::plain(BlockState::Missing);
    };
    let text = to_lf(content);
    let starts: Vec<_> = START_RE.captures_iter(&text).collect();
    let Some(first) = starts.first() else {
        return BlockInspection::plain(BlockState::Missing);
    };
    let version = first
        .get(1)
        .map_or(0, |m| m.as_str().parse::<i64>().unwrap_or(i64::MAX));
    let corrupt = |reason: String| BlockInspection {
        state: BlockState::Corrupt,
        version: Some(version),
        reason: Some(reason),
        range: None,
    };
    if starts.len() > 1 {
        return corrupt(format!("{} start markers", starts.len()));
    }
    let whole = first.get(0).expect("whole match");
    let start = whole.start();
    let Some(end_rel) = text[whole.end()..].find(CLAUDE_MD_END) else {
        return corrupt("start marker without end marker".into());
    };
    let end = whole.end() + end_rel + CLAUDE_MD_END.len();
    let current = i64::from(PROTOCOL_VERSION);
    let state = if version < current {
        BlockState::Outdated
    } else if version > current {
        BlockState::Newer
    } else if text[start..end] == *CLAUDE_MD_BLOCK {
        BlockState::Current
    } else {
        BlockState::Modified
    };
    BlockInspection {
        state,
        version: Some(version),
        reason: None,
        range: Some((start, end)),
    }
}

fn with_crlf(next: String, crlf: bool) -> String {
    if crlf {
        next.replace('\n', "\r\n")
    } else {
        next
    }
}

/// The new CLAUDE.md content (None = no file yet): the block replaced in place, or appended when missing. Refuses a
/// corrupt block, and a newer one unless `force`. Keeps CRLF line endings.
pub fn upsert_block(existing: Option<&str>, force: bool) -> Result<String, InitRefused> {
    let Some(existing) = existing.filter(|e| !is_blank(e)) else {
        return Ok(format!("{CLAUDE_MD_BLOCK}\n"));
    };
    let info = inspect_block(Some(existing));
    if info.state == BlockState::Corrupt {
        return Err(InitRefused(format!(
            "AWM block in CLAUDE.md is corrupt ({}); fix it by hand, then rerun awm init.",
            info.reason.unwrap_or_default()
        )));
    }
    if info.state == BlockState::Newer && !force {
        return Err(InitRefused(format!(
            "AWM block in CLAUDE.md was written by a newer awm (protocol {} > {PROTOCOL_VERSION}); update awm, or pass --force to downgrade it.",
            info.version.unwrap_or(0)
        )));
    }
    let crlf = existing.contains("\r\n");
    let text = to_lf(existing);
    let next = match info.range {
        None => format!("{}\n\n{CLAUDE_MD_BLOCK}\n", trim_end_js(&text)),
        Some((start, end)) => format!("{}{CLAUDE_MD_BLOCK}{}", &text[..start], &text[end..]),
    };
    if next == text {
        return Ok(existing.to_string()); // unchanged: keep the bytes as they are
    }
    Ok(with_crlf(next, crlf))
}

/// Inverse of [`upsert_block`]: cuts the block and one adjacent blank line (None = no file).
pub fn remove_block(existing: Option<&str>) -> Result<Option<String>, InitRefused> {
    let Some(existing) = existing else {
        return Ok(None);
    };
    let info = inspect_block(Some(existing));
    let Some((start, end)) = info.range else {
        if info.state == BlockState::Corrupt {
            return Err(InitRefused(format!(
                "AWM block in CLAUDE.md is corrupt ({}); fix it by hand, then rerun awm init --remove.",
                info.reason.unwrap_or_default()
            )));
        }
        return Ok(Some(existing.to_string()));
    };
    let crlf = existing.contains("\r\n");
    let text = to_lf(existing);
    let mut before = text[..start].to_string();
    let mut after = text[end..].to_string();
    if let Some(rest) = after.strip_prefix('\n') {
        after = rest.to_string();
    }
    if before.is_empty() {
        after = after.trim_start_matches('\n').to_string();
    } else if before.ends_with("\n\n") || (before.ends_with('\n') && after.is_empty()) {
        before.pop();
    }
    Ok(Some(with_crlf(before + &after, crlf)))
}

/// Exit code of `--check` for a block state (0 current, 1 `awm init` fixes it, 2 newer / corrupt).
pub fn check_exit(state: BlockState) -> u8 {
    match state {
        BlockState::Current => 0,
        BlockState::Missing | BlockState::Outdated | BlockState::Modified => 1,
        BlockState::Newer | BlockState::Corrupt => 2,
    }
}

pub fn check_message(info: &BlockInspection) -> String {
    let v = PROTOCOL_VERSION;
    let found = info.version.unwrap_or(0);
    match info.state {
        BlockState::Current => format!("current (protocol {v})"),
        BlockState::Missing => "missing (no AWM block; run awm init)".into(),
        BlockState::Outdated => {
            format!("outdated (v{found} \u{2192} v{v}; run awm init to upgrade)")
        }
        BlockState::Modified => format!(
            "modified (protocol {v}, differs from the canonical block; awm init replaces it)"
        ),
        BlockState::Newer => format!(
            "newer (written by a newer awm: protocol {found} > {v}; update awm, or awm init --force)"
        ),
        BlockState::Corrupt => format!(
            "corrupt ({}; fix by hand)",
            info.reason.clone().unwrap_or_default()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_starts_with_the_current_marker() {
        assert!(
            CLAUDE_MD_BLOCK.starts_with(&format!("<!-- awm:start protocol={PROTOCOL_VERSION} -->"))
        );
        assert!(CLAUDE_MD_BLOCK.ends_with(CLAUDE_MD_END));
    }

    #[test]
    fn creates_appends_replaces_and_removes() {
        let created = upsert_block(None, false).unwrap();
        assert_eq!(created, format!("{CLAUDE_MD_BLOCK}\n"));
        assert_eq!(inspect_block(Some(&created)).state, BlockState::Current);
        let appended = upsert_block(Some("# Mine\n\nText\n\n\n"), false).unwrap();
        assert_eq!(appended, format!("# Mine\n\nText\n\n{CLAUDE_MD_BLOCK}\n"));
        assert_eq!(upsert_block(Some(&appended), false).unwrap(), appended);
        assert_eq!(
            remove_block(Some(&appended)).unwrap().unwrap(),
            "# Mine\n\nText\n"
        );
        assert_eq!(remove_block(Some(&created)).unwrap().unwrap(), "");
    }

    #[test]
    fn crlf_files_stay_crlf_and_old_blocks_upgrade() {
        let old =
            "intro\r\n\r\n<!-- awm:start protocol=3 -->\r\nold\r\n<!-- awm:end -->\r\ntail\r\n";
        let info = inspect_block(Some(old));
        assert_eq!((info.state, info.version), (BlockState::Outdated, Some(3)));
        let up = upsert_block(Some(old), false).unwrap();
        assert!(up.contains("\r\n") && !up.replace("\r\n", "").contains('\n'));
        assert_eq!(inspect_block(Some(&up)).state, BlockState::Current);
        assert!(up.ends_with("<!-- awm:end -->\r\ntail\r\n"));
    }

    #[test]
    fn newer_needs_force_and_corrupt_is_refused() {
        let newer = "<!-- awm:start protocol=9999 -->\nx\n<!-- awm:end -->\n";
        assert!(
            upsert_block(Some(newer), false)
                .unwrap_err()
                .0
                .contains("newer awm (protocol 9999")
        );
        assert!(upsert_block(Some(newer), true).is_ok());
        let corrupt = "<!-- awm:start -->\nno end";
        let e = upsert_block(Some(corrupt), true).unwrap_err();
        assert!(e.0.contains("start marker without end marker"));
        assert!(
            remove_block(Some(corrupt))
                .unwrap_err()
                .0
                .ends_with("rerun awm init --remove.")
        );
        let two = format!("{CLAUDE_MD_BLOCK}\n{CLAUDE_MD_BLOCK}\n");
        assert_eq!(
            inspect_block(Some(&two)).reason.as_deref(),
            Some("2 start markers")
        );
    }
}

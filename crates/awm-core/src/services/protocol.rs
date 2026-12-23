//! Port of `packages/server/src/services/protocol.ts` and the protocol texts of the Node server: the text of the
//! agent protocol (CLAUDE.md block, MCP instructions, MCP guide), the status of a client's declared protocol and the
//! `register_agent` notice. `registerAgentResult` / `credentialFields` need the agents service
//! (`RegisterResult`) and follow with it.
//!
//! The texts live in `protocol/*.txt` (the single source since the Node server was removed). `pnpm check`
//! (`scripts/check-consistency.mjs`) hashes them against `scripts/protocol-fingerprints.mjs`: change a text, decide on
//! a protocol bump, then update the fingerprints there.

use awm_shared::model_a::ProtocolStatus;

pub use crate::PROTOCOL_VERSION;

/// `CLAUDE_MD_BLOCK` of `cli/claude-md-block.ts` (markers included), as `awm init` writes it.
pub const CLAUDE_MD_BLOCK: &str = include_str!("../../protocol/claude-md-block.txt");
/// `MCP_INSTRUCTIONS` of `mcp/server.ts`: the short form served as the MCP server instructions.
pub const MCP_INSTRUCTIONS: &str = include_str!("../../protocol/mcp-instructions.txt");
/// `MCP_GUIDE` of `mcp/guide.ts`: the long form served as the MCP resource `awm://guide`.
pub const MCP_GUIDE: &str = include_str!("../../protocol/mcp-guide.txt");

/// `protocolStatus` of `@awm/shared`: missing or lower = outdated.
pub fn protocol_status(client: Option<i64>) -> ProtocolStatus {
    protocol_status_for(client, i64::from(PROTOCOL_VERSION))
}

pub fn protocol_status_for(client: Option<i64>, server: i64) -> ProtocolStatus {
    match client {
        None => ProtocolStatus::Outdated,
        Some(c) if c < server => ProtocolStatus::Outdated,
        Some(c) if c == server => ProtocolStatus::Current,
        Some(_) => ProtocolStatus::Newer,
    }
}

/// One-line notice for `register_agent` when the client's protocol differs from the server's (`None` when current).
/// Agents relay it to the user once; it never fails the call.
pub fn protocol_notice(status: ProtocolStatus, client: Option<i64>) -> Option<String> {
    protocol_notice_for(status, client, i64::from(PROTOCOL_VERSION))
}

pub fn protocol_notice_for(
    status: ProtocolStatus,
    client: Option<i64>,
    server: i64,
) -> Option<String> {
    match status {
        ProtocolStatus::Current => None,
        // Node prints `undefined`/`null` here too; a newer client always declared a number.
        ProtocolStatus::Newer => Some(format!(
            "Your AWM instructions are protocol {}; this AWM server is older (protocol {server}). Some steps may not work. Tell the user once: rebuild and restart AWM.",
            client.map_or_else(|| "null".to_owned(), |c| c.to_string())
        )),
        ProtocolStatus::Outdated => {
            let declared = client.map_or_else(
                || "unversioned (protocol 0)".to_owned(),
                |c| format!("protocol {c}"),
            );
            Some(format!(
                "Your AWM instructions are {declared}; this server speaks protocol {server}. Follow the server's MCP instructions. Tell the user once: run \"awm init <repo>\" to refresh CLAUDE.md, or update the awm plugin."
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Ported from protocol.test.ts "plugin PROTOCOL_VERSION equals AWM_PROTOCOL_VERSION" (server side of the pair)
    #[test]
    fn version_is_the_shared_one() {
        assert_eq!(
            i64::from(PROTOCOL_VERSION),
            awm_shared::model_a::AWM_PROTOCOL_VERSION
        );
    }

    // Ported from protocol.test.ts "every protocol text names protocolVersion and the current version"
    #[test]
    fn texts_name_the_version() {
        let v = PROTOCOL_VERSION;
        assert!(CLAUDE_MD_BLOCK.contains(&format!("<!-- awm:start protocol={v} -->")));
        assert!(MCP_INSTRUCTIONS.starts_with(&format!("AWM agent protocol v{v}.")));
        assert!(
            MCP_INSTRUCTIONS.chars().count() <= 3600,
            "MCP instructions must fit the client limit"
        );
        assert!(MCP_INSTRUCTIONS.contains("awm://guide"));
        let rules = MCP_INSTRUCTIONS
            .lines()
            .filter(|l| {
                l.split_once(". ")
                    .is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            })
            .count();
        assert!(rules <= 8, "at most 8 numbered rules");
    }

    // Ported from protocol.test.ts "protocolStatus maps undefined/lower/equal/higher"
    #[test]
    fn status_maps_missing_lower_equal_higher() {
        let v = i64::from(PROTOCOL_VERSION);
        assert_eq!(protocol_status(None), ProtocolStatus::Outdated);
        assert_eq!(protocol_status(Some(v - 1)), ProtocolStatus::Outdated);
        assert_eq!(protocol_status(Some(v)), ProtocolStatus::Current);
        assert_eq!(protocol_status(Some(v + 1)), ProtocolStatus::Newer);
        assert_eq!(protocol_status_for(Some(2), 3), ProtocolStatus::Outdated);
    }

    #[test]
    fn notice_texts_as_node() {
        assert_eq!(
            protocol_notice_for(ProtocolStatus::Current, Some(54), 54),
            None
        );
        assert_eq!(
            protocol_notice_for(ProtocolStatus::Outdated, None, 54).unwrap(),
            "Your AWM instructions are unversioned (protocol 0); this server speaks protocol 54. Follow the server's MCP instructions. Tell the user once: run \"awm init <repo>\" to refresh CLAUDE.md, or update the awm plugin."
        );
        assert!(
            protocol_notice_for(ProtocolStatus::Outdated, Some(40), 54)
                .unwrap()
                .starts_with("Your AWM instructions are protocol 40; this server")
        );
        assert_eq!(
            protocol_notice_for(ProtocolStatus::Newer, Some(60), 54).unwrap(),
            "Your AWM instructions are protocol 60; this AWM server is older (protocol 54). Some steps may not work. Tell the user once: rebuild and restart AWM."
        );
    }
}

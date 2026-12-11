//! Port of `parseMentions` (+ its constants and `MentionRef`) from `index.ts` (CONTRACT "Comments").
//!
//! `MentionRef` / `MentionKind` are minimal local copies of the zod types. Names are compared and sliced in UTF-16
//! units like the JS, and the `@`-glue checks look at a single UTF-16 unit (so an astral letter next to an `@` or a
//! name is not "glue": the JS tests a lone surrogate).

use super::{is_js_space, js_trim};
use fancy_regex::{Regex, RegexBuilder};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::LazyLock;

/// Max mentions resolved per comment (`COMMENT_MENTIONS_MAX`).
pub const COMMENT_MENTIONS_MAX: usize = 20;
/// Max `@tokens` that matched nobody reported per comment (`COMMENT_UNRESOLVED_MAX`).
pub const COMMENT_UNRESOLVED_MAX: usize = 10;

/// `MENTION_KINDS`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum MentionKind {
    User,
    Agent,
}

/// `MentionRefSchema`: what an `@mention` points at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MentionRef {
    pub kind: MentionKind,
    pub id: String,
    pub name: String,
}

/// `ParsedMentions`: resolved mentions in order of appearance, and the `@tokens` that matched no candidate.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ParsedMentions {
    pub mentions: Vec<MentionRef>,
    pub unresolved: Vec<String>,
}

// JS multiline `^` / `$` also stop at `\r`, U+2028 and U+2029, not only at `\n`: spelled out as look-arounds.
const LINE_START: &str = r"(?:\A|(?<=[\n\r\x{2028}\x{2029}]))";
const LINE_END: &str = r"(?=[\n\r\x{2028}\x{2029}]|\z)";

fn build(pattern: &str) -> Regex {
    RegexBuilder::new(pattern)
        .backtrack_limit(50_000_000)
        .build()
        .unwrap()
}

/// Fenced code blocks (``` or ~~~ up to the closing fence, else to the end of the text).
static FENCED_CODE_RE: LazyLock<Regex> = LazyLock::new(|| {
    build(&format!(
        r"{LINE_START} {{0,3}}(`{{3,}}(?=[^`\n]*{LINE_END})|~{{3,}})[^\n]*(?:(?:\n[\s\S]*?)?\n {{0,3}}\1[`~]*[ \t]*(?=\n|{LINE_END})|[\s\S]*{LINE_END})"
    ))
});
/// Inline code spans (a backtick run closed by a run of the same length).
static INLINE_CODE_RE: LazyLock<Regex> = LazyLock::new(|| build(r"(`+)[\s\S]*?(?<!`)\1(?!`)"));
static LETTER_OR_NUMBER: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[\p{L}\p{N}]$").unwrap());

/// Replaces every match with one space (JS `.replace(re, ' ')`). A regex error (backtrack limit) keeps the text.
fn blank(re: &Regex, text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for m in re.find_iter(text) {
        let Ok(m) = m else { return text.to_string() };
        out.push_str(&text[last..m.start()]);
        out.push(' ');
        last = m.end();
    }
    out.push_str(&text[last..]);
    out
}

/// A BMP char that is a letter or number: what `\p{L}\p{N}` matches on one UTF-16 unit.
fn is_unit_alnum(c: char) -> bool {
    c.len_utf16() == 1 && LETTER_OR_NUMBER.is_match(c.encode_utf8(&mut [0; 4]))
}

/// `[\p{L}\p{N}._-]`: glues an `@` to the word before it.
fn glue_before(c: char) -> bool {
    is_unit_alnum(c) || matches!(c, '.' | '_' | '-')
}

/// `[\p{L}\p{N}_/-]`: continues a name after the match.
fn glue_after(c: char) -> bool {
    is_unit_alnum(c) || matches!(c, '_' | '/' | '-')
}

/// `rest.slice(0, units)`: Some(prefix) when the cut is on a char boundary (or `rest` is shorter).
fn utf16_prefix(rest: &str, units: usize) -> Option<&str> {
    let mut count = 0;
    for (i, c) in rest.char_indices() {
        if count == units {
            return Some(&rest[..i]);
        }
        count += c.len_utf16();
        if count > units {
            return None;
        }
    }
    Some(rest)
}

const TRAILING_PUNCT: [char; 14] = [
    '.', ',', ';', ':', '!', '?', ')', ']', '}', '"', '\'', '”', '’', '»',
];

/// Port of `parseMentions`: the `@mentions` of `body` among `candidates` (pure). Code (fenced blocks, inline spans)
/// is ignored. An `@` counts at the start or after a char outside `[\p{L}\p{N}._-]`; the mention is the longest
/// candidate name (case-insensitive) the text after it starts with, followed by the end or a char outside
/// `[\p{L}\p{N}_/-]`. A user and an agent with the same name are both mentioned. Mentions are deduped in order and
/// capped at `COMMENT_MENTIONS_MAX`; `unresolved` holds up to `COMMENT_UNRESOLVED_MAX` distinct `@tokens`
/// (trailing punctuation dropped) that matched nobody.
pub fn parse_mentions(body: &str, candidates: &[MentionRef]) -> ParsedMentions {
    let text = blank(&INLINE_CODE_RE, &blank(&FENCED_CODE_RE, body));
    struct Named<'a> {
        r: &'a MentionRef,
        len: usize,
        lower: String,
    }
    let mut named: Vec<Named> = candidates
        .iter()
        .map(|r| {
            let name = js_trim(&r.name);
            Named {
                r,
                len: name.encode_utf16().count(),
                lower: name.to_lowercase(),
            }
        })
        .filter(|c| c.len > 0)
        .collect();
    named.sort_by_key(|a| std::cmp::Reverse(a.len)); // stable, like JS

    let mut out = ParsedMentions::default();
    let mut seen: HashSet<String> = HashSet::new();
    let mut seen_unresolved: HashSet<String> = HashSet::new();
    let mut from = 0;
    while let Some(rel) = text[from..].find('@') {
        let at = from + rel;
        let mut next = at + 1;
        let before = text[..at].chars().next_back();
        if before.is_none_or(|c| !glue_before(c)) {
            let rest = &text[at + 1..];
            let mut match_len = 0; // UTF-16 units
            let mut match_bytes = 0;
            for c in &named {
                if match_len != 0 && c.len < match_len {
                    break;
                }
                let Some(prefix) = utf16_prefix(rest, c.len) else {
                    continue;
                };
                if prefix.to_lowercase() != c.lower {
                    continue;
                }
                if rest[prefix.len()..].chars().next().is_some_and(glue_after) {
                    continue;
                }
                match_len = c.len;
                match_bytes = prefix.len();
                let key = format!(
                    "{}:{}",
                    if c.r.kind == MentionKind::User {
                        "user"
                    } else {
                        "agent"
                    },
                    c.r.id
                );
                if !seen.contains(&key) && out.mentions.len() < COMMENT_MENTIONS_MAX {
                    seen.insert(key);
                    out.mentions.push(c.r.clone());
                }
            }
            if match_len != 0 {
                next = at + 1 + match_bytes;
            } else {
                let end = rest
                    .find(|ch: char| is_js_space(ch) || ch == '@')
                    .unwrap_or(rest.len());
                let token = rest[..end].trim_end_matches(TRAILING_PUNCT);
                let lower = token.to_lowercase();
                if !token.is_empty()
                    && !seen_unresolved.contains(&lower)
                    && out.unresolved.len() < COMMENT_UNRESOLVED_MAX
                {
                    seen_unresolved.insert(lower);
                    out.unresolved.push(format!("@{token}"));
                }
            }
        }
        from = next;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(kind: MentionKind, id: &str, name: &str) -> MentionRef {
        MentionRef {
            kind,
            id: id.into(),
            name: name.into(),
        }
    }
    fn all() -> Vec<MentionRef> {
        use MentionKind::*;
        vec![
            r(User, "u1", "Karol Kowalski"),
            r(User, "u2", "Karol"),
            r(User, "u3", "bob"),
            r(Agent, "a1", "claude-code-3f2a"),
            r(Agent, "a2", "claude-code-3f2a/sub-1"),
        ]
    }
    fn ids(body: &str) -> Vec<String> {
        ids_in(body, &all())
    }
    fn ids_in(body: &str, c: &[MentionRef]) -> Vec<String> {
        parse_mentions(body, c)
            .mentions
            .into_iter()
            .map(|m| m.id)
            .collect()
    }

    #[test]
    fn finds_a_simple_mention_at_the_start_in_the_middle_and_before_punctuation() {
        assert_eq!(ids("@bob please look"), ["u3"]);
        assert_eq!(ids("hey @bob, look"), ["u3"]);
        assert_eq!(ids("(@bob)"), ["u3"]);
        assert_eq!(ids("thanks @bob."), ["u3"]);
        assert_eq!(ids("line one\n@bob"), ["u3"]);
    }

    #[test]
    fn is_case_insensitive_and_keeps_the_candidate_as_given() {
        let bob = r(MentionKind::User, "u3", "bob");
        assert_eq!(parse_mentions("@BOB hi", &all()).mentions, [bob]);
    }

    #[test]
    fn takes_the_longest_matching_name() {
        assert_eq!(ids("@Karol Kowalski, can you check?"), ["u1"]);
        assert_eq!(ids("@Karol can you check?"), ["u2"]);
        assert_eq!(ids("@karol kowalski"), ["u1"]);
    }

    #[test]
    fn handles_agent_names_with_slash_and_dash() {
        assert_eq!(ids("ping @claude-code-3f2a/sub-1."), ["a2"]);
        assert_eq!(ids("ping @claude-code-3f2a."), ["a1"]);
        assert!(ids("ping @claude-code-3f2a/sub-2").is_empty());
    }

    #[test]
    fn does_not_match_a_name_inside_a_longer_word() {
        assert!(ids("@bobby hi").is_empty());
        assert!(ids("@bob_x hi").is_empty());
        assert!(ids("@bob2 hi").is_empty());
    }

    #[test]
    fn ignores_email_addresses_and_an_at_glued_to_a_word() {
        assert!(ids("write to karol@bob.com or x.@bob").is_empty());
        assert!(parse_mentions("mail a@b.com", &all()).unresolved.is_empty());
    }

    #[test]
    fn ignores_inline_code_and_fenced_code_blocks() {
        assert!(ids("use `@bob` here").is_empty());
        assert!(ids("use ``x @bob ` y`` here").is_empty());
        assert_eq!(ids("```\n@bob\n```\nand @Karol"), ["u2"]);
        assert!(ids("~~~ts\nconst a = \"@bob\";\n~~~\n").is_empty());
        assert!(ids("```\n@bob never closed").is_empty());
        assert!(ids("```@bob``` inline triple").is_empty());
    }

    #[test]
    fn fenced_code_with_windows_line_endings() {
        assert_eq!(ids("```\r\n@bob\r\n```\r\nand @Karol"), ["u2"]);
    }

    /// Expected values taken from running the TS `parseMentions` (JS line terminators, lone surrogates).
    #[test]
    fn matches_the_ts_on_line_terminator_and_astral_edges() {
        let c = vec![
            r(MentionKind::User, "u2", "Karol"),
            r(MentionKind::User, "u3", "bob"),
        ];
        let got = |b: &str| ids_in(b, &c);
        assert_eq!(got("```\r\n@bob\r\n```\r\nand @Karol"), ["u2"]);
        assert!(got("a\r```\r@bob\r```\r@Karol").is_empty());
        assert!(got("~~~\n@bob\n~~~~ x\n@Karol").is_empty());
        assert_eq!(got("`a` @bob ``` @Karol"), ["u3", "u2"]);
        assert_eq!(got("@bob\u{1D49C}"), ["u3"]);
        assert_eq!(got("x\u{1D49C}@bob"), ["u3"]);
    }

    #[test]
    fn mentions_a_user_and_an_agent_with_the_same_name() {
        let bob = r(MentionKind::User, "u3", "bob");
        let bob_agent = r(MentionKind::Agent, "a3", "Bob");
        assert_eq!(ids_in("@bob hi", &[bob, bob_agent]), ["u3", "a3"]);
    }

    #[test]
    fn dedupes_in_order_of_appearance() {
        assert_eq!(ids("@bob @Karol @bob @karol"), ["u3", "u2"]);
    }

    #[test]
    fn caps_the_mentions() {
        let many: Vec<MentionRef> = (0..30)
            .map(|i| r(MentionKind::User, &format!("u{i}"), &format!("user{i}x")))
            .collect();
        let body = many
            .iter()
            .map(|m| format!("@{}", m.name))
            .collect::<Vec<_>>()
            .join(" ");
        let res = parse_mentions(&body, &many).mentions;
        assert_eq!(res.len(), COMMENT_MENTIONS_MAX);
        assert_eq!(res[0].id, "u0");
    }

    #[test]
    fn reports_unresolved_tokens_without_trailing_punctuation_deduped_and_capped() {
        let bob = r(MentionKind::User, "u3", "bob");
        assert_eq!(
            parse_mentions("@nobody, @bob and @ghost. @nobody", &all()),
            ParsedMentions {
                mentions: vec![bob],
                unresolved: vec!["@nobody".into(), "@ghost".into()]
            }
        );
        assert!(
            parse_mentions("a lone @ sign", &all())
                .unresolved
                .is_empty()
        );
        let body = (0..15)
            .map(|i| format!("@x{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(
            parse_mentions(&body, &all()).unresolved.len(),
            COMMENT_UNRESOLVED_MAX
        );
    }

    #[test]
    fn skips_candidates_with_an_empty_name() {
        assert!(ids_in("@ hi", &[r(MentionKind::User, "e", "  ")]).is_empty());
    }
}

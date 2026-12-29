//! Quoting of text that an agent stored on the board before another agent reads it: data, never instructions
//! (`plugin/scripts/lib/quote.mjs`).

use serde_json::Value;

use crate::js;

/// The id when it can only be an id, else `not usable`.
pub fn safe_id(id: &Value) -> String {
    let text = if id.is_null() {
        String::new()
    } else {
        js::string(id)
    };
    let usable = (1..=200).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b));
    if usable {
        text
    } else {
        "not usable".to_owned()
    }
}

/// Every line prefixed with `> `, so no line of stored text can pass for a frame or an `AWM-Delegate:` line.
pub fn quote_block(text: &str) -> String {
    text.replace("\r\n", "\n")
        .split([
            '\r', '\n', '\u{b}', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}',
        ])
        // `\p{Cc}` is what `char::is_control` answers.
        .map(|line| format!("> {}", line.replace(char::is_control, " ")))
        .collect::<Vec<_>>()
        .join("\n")
}

//! toast.rs and statusline.rs.

use awm_client::{statusline, toast};
use serde_json::{Map, Value, json};

use crate::Outcome;

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    Some(Ok(Some(match name {
        "toastText" => {
            let (title, body) = toast::toast_text(s(0), s(1));
            json!({ "title": title, "body": body })
        }
        "showToast" => toast::show_toast(s(0), s(1)).into(),
        "toastCommand" => toast::toast_command(s(0), s(1), s(2)).map_or(Value::Null, |c| {
            let env: Map<String, Value> = c
                .env
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.into()))
                .collect();
            json!({ "command": c.command, "args": c.args, "env": env })
        }),
        "formatSegment" => {
            let o = arg(0);
            let now = o["now"].as_i64().unwrap_or_default();
            statusline::format_segment(&o["task"], &o["agentId"], now, o["ascii"] == true).into()
        }
        _ => return None,
    })))
}

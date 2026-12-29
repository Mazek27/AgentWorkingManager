//! Token usage and turns read from a Claude Code transcript, and the pure part of subtask effort.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

use serde_json::{Map, Value, json};

use crate::{js, text};

pub const TRANSCRIPT_MAX_BYTES: u64 = 500 * 1024 * 1024;
pub const TURN_MAX_BYTES: u64 = 5 * 1024 * 1024;
const EFFORT_SECONDS_MAX: i64 = 30 * 24 * 3600;

/// `[inputTokens, outputTokens, cacheReadTokens]` and the model of one message.
struct Counts {
    tokens: [u64; 3],
    model: Option<String>,
}

fn token_count(v: &Value) -> u64 {
    v.as_f64().filter(|f| *f > 0.0).map_or(0, |f| f as u64)
}

fn transcript_model(v: &Value) -> Option<String> {
    let name = js::slice(js::trim(v.as_str()?), 100);
    (!name.is_empty() && name != "<synthetic>").then_some(name)
}

/// The id (`""` = none) and counts of an `assistant` line inside the window.
fn usage_of(
    line: &str,
    window: Option<(Option<i64>, Option<i64>)>,
    sidechain: bool,
) -> Option<(String, Counts)> {
    if !line.contains("\"assistant\"") {
        return None;
    }
    let entry = js::parse(line)?;
    if entry["type"] != "assistant" || (entry["isSidechain"] == Value::Bool(true) && !sidechain) {
        return None;
    }
    let message = &entry["message"];
    let usage = &message["usage"];
    if !usage.is_object() && !usage.is_array() {
        return None;
    }
    if let Some((from, to)) = window {
        let at = entry["timestamp"].as_str().and_then(js::date_parse)?;
        // `None` = NaN: nothing is inside.
        if !(at >= from? && at <= to?) {
            return None;
        }
    }
    let count = |key: &str| token_count(&usage[key]);
    let tokens = [
        count("input_tokens").saturating_add(count("cache_creation_input_tokens")),
        count("output_tokens"),
        count("cache_read_input_tokens"),
    ];
    let id = message["id"].as_str().unwrap_or_default().to_owned();
    let model = transcript_model(&message["model"]);
    Some((id, Counts { tokens, model }))
}

/// `{inputTokens, outputTokens, cacheReadTokens, model?}` of the transcript's messages in `[from, to]` (every message
/// when `from_iso` is `None`), de-duplicated by `message.id`; `None` = tokens unknown.
pub fn transcript_usage(
    path: &str,
    from_iso: Option<&str>,
    to_iso: Option<&str>,
    max_bytes: u64,
    sidechain: bool,
) -> Option<Value> {
    if path.is_empty() || std::fs::metadata(path).ok()?.len() > max_bytes {
        return None;
    }
    let window = from_iso.map(|from| {
        let to = match to_iso.filter(|t| !t.is_empty()) {
            Some(to) => js::date_parse(to),
            None => Some(i64::MAX),
        };
        (js::date_parse(from), to)
    });
    // In order of first appearance: it breaks the tie between models.
    let mut messages: Vec<Counts> = Vec::new();
    let mut by_id: HashMap<String, usize> = HashMap::new();
    let mut anonymous = 0;
    let mut reader = BufReader::new(File::open(path).ok()?);
    let mut raw = Vec::new();
    loop {
        raw.clear();
        if reader.read_until(b'\n', &mut raw).ok()? == 0 {
            break;
        }
        let chunk = String::from_utf8_lossy(&raw);
        // The line ends of Node's readline: also a lone CR, U+2028 and U+2029.
        for line in chunk.split(['\n', '\r', '\u{2028}', '\u{2029}']) {
            let Some((mut id, counts)) = usage_of(line, window, sidechain) else {
                continue;
            };
            if id.is_empty() {
                id = format!("#{anonymous}");
                anonymous += 1;
            }
            match by_id.get(&id).and_then(|&i| messages.get_mut(i)) {
                Some(prev) => {
                    for (a, b) in prev.tokens.iter_mut().zip(counts.tokens) {
                        *a = (*a).max(b);
                    }
                    prev.model = prev.model.take().or(counts.model);
                }
                None => {
                    by_id.insert(id, messages.len());
                    messages.push(counts);
                }
            }
        }
    }
    if messages.is_empty() {
        return None;
    }
    let mut total = [0u64; 3];
    let mut by_model: Vec<(&str, u64)> = Vec::new();
    for m in &messages {
        for (a, b) in total.iter_mut().zip(m.tokens) {
            *a = a.saturating_add(b);
        }
        let Some(model) = m.model.as_deref() else {
            continue;
        };
        match by_model.iter_mut().find(|x| x.0 == model) {
            Some(x) => x.1 = x.1.saturating_add(m.tokens[1]),
            None => by_model.push((model, m.tokens[1])),
        }
    }
    let mut best: Option<(&str, u64)> = None;
    for (model, output) in by_model {
        if best.is_none_or(|b| output > b.1) {
            best = Some((model, output));
        }
    }
    let [input, output, cache] = total;
    let mut out = json!({"inputTokens": input, "outputTokens": output, "cacheReadTokens": cache});
    if let Some((model, _)) = best {
        out["model"] = model.into();
    }
    Some(out)
}

/// The complete lines appended to `path` since byte `offset` (at most `max_bytes`, the newest ones) and the offset for
/// the next call; `None` when the file is missing or unreadable.
pub fn read_turn(path: &str, offset: &Value, max_bytes: u64) -> Option<(Vec<String>, u64)> {
    if path.is_empty() {
        return None;
    }
    let size = std::fs::metadata(path).ok()?.len();
    let mut from = offset
        .as_f64()
        .filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f <= size as f64)
        .map_or(0, |f| f as u64);
    let skipped = size - from > max_bytes;
    if skipped {
        from = size - max_bytes;
    }
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut buf = Vec::new();
    file.take(size - from).read_to_end(&mut buf).ok()?;
    let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
        let next = if skipped {
            from + buf.len() as u64
        } else {
            from
        };
        return Some((Vec::new(), next));
    };
    let lines = String::from_utf8_lossy(&buf[..last_nl])
        .split('\n')
        .skip(usize::from(skipped))
        .filter(|l| !js::trim(l).is_empty())
        .map(str::to_owned)
        .collect();
    Some((lines, from + last_nl as u64 + 1))
}

/// `{seconds, ...usage}` of a measurement from `started_at_iso` to `now`; `None` for an invalid start.
pub fn effort_of(started_at_iso: &str, usage: Option<&Value>, now: i64) -> Option<Value> {
    let started = js::date_parse(started_at_iso)?;
    // Math.round: halves go up.
    let seconds = (now - started + 500)
        .div_euclid(1000)
        .clamp(0, EFFORT_SECONDS_MAX);
    let mut out = Map::new();
    out.insert("seconds".into(), seconds.into());
    if let Some(usage) = usage.and_then(Value::as_object) {
        out.extend(usage.clone());
    }
    Some(Value::Object(out))
}

fn title(v: &Value) -> String {
    if js::truthy(v) {
        js::trim(&text::template(Some(v))).to_owned()
    } else {
        String::new()
    }
}

/// `[{subtaskId, status, effort}]` for the subtasks the sync `items` wrote, matched by title in board order.
pub fn synced_transitions(items: &Value, detail: &Value) -> Vec<Value> {
    let subtasks = detail["subtasks"].as_array();
    let mut used: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for item in items.as_array().into_iter().flatten() {
        let want = js::trim(item["title"].as_str().unwrap_or_default());
        if want.is_empty() {
            continue;
        }
        let found = subtasks.into_iter().flatten().find_map(|s| {
            let id = s["id"].as_str()?;
            (!used.contains(&id) && title(&s["title"]) == want).then_some((s, id))
        });
        let Some((sub, id)) = found else {
            continue;
        };
        used.push(id);
        let mut t = Map::new();
        t.insert("subtaskId".into(), id.into());
        if let Some(status) = sub.get("status") {
            t.insert("status".into(), status.clone());
        }
        t.insert("effort".into(), sub["effort"].clone());
        out.push(Value::Object(t));
    }
    out
}

/// True when a done transition carries a measurement someone else made during the timer's run.
pub fn measured_during_run(timer: &Value, effort: &Value) -> bool {
    let Some(measured) = js::text(&effort["measuredAt"]) else {
        return false;
    };
    if let Some(seen) = timer.get("seenMeasuredAt") {
        return seen.as_str() != Some(measured);
    }
    let started = timer["startedAt"].as_str().and_then(js::date_parse);
    matches!((js::date_parse(measured), started), (Some(m), Some(s)) if m >= s)
}

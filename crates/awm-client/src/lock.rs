//! The merge + deploy lock, pure parts (`plugin/scripts/lib/lock.mjs`, which explains the protocol): the queue tickets
//! and the owner file next to the `flock` file, the holder script, and the wording and tokens of server leases. Node and
//! Rust share the files and the holder script, so formats and names must stay equal.

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::js;
use crate::text::template;

/// The lock file of the merge and the deploy (`lib/orchestrate.mjs`).
pub const DEFAULT_LOCK: &str = "/tmp/awm-merge-deploy.lock";

/// Holder lifetime when nobody releases it.
pub const DEFAULT_TTL_SEC: i64 = 1800;
pub const MAX_TTL_SEC: i64 = 7200;
/// How long `acquire` waits for the lock: below the 600 s limit of one Bash tool call.
pub const DEFAULT_WAIT_SEC: i64 = 540;
pub const MAX_WAIT_SEC: i64 = 86_400;

/// A waiting acquire refreshes its ticket's mtime every few seconds; one silent for this long is dead.
pub const QUEUE_STALE_SEC: i64 = 20;
/// How long a ticket keeps its place after `acquire` gave up.
pub const DEFAULT_PARK_SEC: i64 = 120;
pub const MAX_PARK_SEC: i64 = 900;

/// Written by the holder while it holds the lock.
pub fn owner_path(lock: &str) -> String {
    format!("{lock}.owner")
}

/// Its existence ends the holder of `token`.
pub fn release_path(lock: &str, token: &str) -> String {
    format!("{lock}.release.{token}")
}

pub fn queue_dir(lock: &str) -> String {
    format!("{lock}.queue")
}

/// `<ms since epoch, 14 digits>-<hex token>`; anything else in the queue directory is ignored.
pub fn is_ticket_name(name: &str) -> bool {
    name.split_once('-').is_some_and(|(ms, token)| {
        ms.len() == 14
            && ms.bytes().all(|b| b.is_ascii_digit())
            && !token.is_empty()
            && token
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub fn ticket_name(ms: i64, token: &str) -> String {
    format!("{:014}-{token}", ms.max(0))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ticket {
    /// The waiting acquire.
    pub pid: Option<i64>,
    pub owner: String,
    pub since: Option<String>,
    pub park: i64,
    pub parked: bool,
}

/// `Number.parseInt(text, 10)`, `None` = NaN.
fn parse_int(text: Option<&&str>) -> Option<i64> {
    let text = js::trim(text?);
    let digits = text.trim_start_matches(['+', '-']);
    let sign = &text[..text.len() - digits.len()];
    let end = digits
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(digits.len());
    if end == 0 || sign.len() > 1 {
        return None;
    }
    let n = digits[..end].parse().unwrap_or(i64::MAX);
    Some(if sign == "-" { -n } else { n })
}

/// `key=value` lines, the last one of a key wins; `None` for blank text.
fn fields(text: &str) -> Option<HashMap<&str, &str>> {
    (!js::trim(text).is_empty()).then(|| {
        text.split('\n')
            .filter_map(|l| l.split_once('='))
            .filter(|(key, _)| !key.is_empty())
            .collect()
    })
}

pub fn format_ticket(t: &Ticket) -> String {
    format!(
        "pid={}\nowner={}\nsince={}\npark={}\nparked={}\n",
        t.pid.unwrap_or_default(),
        clean_owner(&t.owner),
        t.since.as_deref().unwrap_or_default(),
        t.park,
        u8::from(t.parked)
    )
}

/// `None` for an empty file.
pub fn parse_ticket(text: &str) -> Option<Ticket> {
    let out = fields(text)?;
    Some(Ticket {
        pid: parse_int(out.get("pid")).filter(|&n| n != 0),
        owner: out.get("owner").copied().unwrap_or_default().to_owned(),
        since: out
            .get("since")
            .filter(|s| !s.is_empty())
            .map(|&s| s.to_owned()),
        park: parse_int(out.get("park"))
            .filter(|&n| n >= 0)
            .map_or(DEFAULT_PARK_SEC, |n| n.min(MAX_PARK_SEC)),
        parked: out.get("parked") == Some(&"1"),
    })
}

/// `parked` (keeps its place for `park` seconds after its mtime), `waiting` (its acquire is alive and refreshed it) or
/// `dead` (anything else: skipped and pruned).
pub fn ticket_state(
    ticket: Option<&Ticket>,
    now: i64,
    mtime_ms: f64,
    alive: impl Fn(i64) -> bool,
) -> &'static str {
    let Some(t) = ticket else { return "dead" };
    let within = |sec: i64| now as f64 - mtime_ms < (sec * 1000) as f64;
    if t.parked {
        return if within(t.park) { "parked" } else { "dead" };
    }
    if t.pid.is_some_and(alive) && within(QUEUE_STALE_SEC) {
        "waiting"
    } else {
        "dead"
    }
}

/// A live ticket of the queue.
#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub position: usize,
    pub state: &'static str,
    pub ticket: Ticket,
}

/// Whether the ticket `name` may start its holder: a waiting ticket ahead holds the turn, a parked one only while the
/// lock is busy.
pub fn may_try(entries: &[Entry], name: &str, lock_free: bool) -> bool {
    !entries.iter().any(|e| {
        e.name.as_str() < name && (e.state == "waiting" || (e.state == "parked" && !lock_free))
    })
}

/// Whether there are tickets ahead of `name` and all are only parked.
pub fn only_parked_ahead(entries: &[Entry], name: &str) -> bool {
    let mut ahead = entries.iter().filter(|e| e.name.as_str() < name).peekable();
    ahead.peek().is_some() && ahead.all(|e| e.state == "parked")
}

/// What `flock` runs once it holds the lock. $1 owner file, $2 release file, $3 token, $4 ttl seconds, $5 owner label,
/// $6 pid of the waiting `acquire`: gone by now = exit at once, so nobody holds the lock without a releaser. Unlike the
/// script's: the temporary file has the random token in its name and is only created (`set -C`), never written through a
/// link that another user planted in /tmp.
pub const HOLDER_SCRIPT: &str = r#"if [ -n "$6" ] && ! kill -0 "$6" 2>/dev/null; then exit 0; fi
tmp="$1.tmp.$3"
(set -C; printf 'token=%s\npid=%s\nowner=%s\nsince=%s\nttl=%s\n' "$3" "$$" "$5" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$4" > "$tmp") && mv -f "$tmp" "$1"
i=0
while [ ! -e "$2" ] && [ "$i" -lt "$4" ]; do sleep 1; i=$((i+1)); done
rm -f "$1" "$2""#;

/// One line, no control characters, at most 200 units.
pub fn clean_owner(text: &str) -> String {
    let text = text.replace(|c: char| c <= '\u{1f}' || c == '\u{7f}', " ");
    js::slice(&js::flat(&text), 200)
}

/// The arguments of `flock` that start the holder of one acquisition.
pub fn holder_args(
    lock: &str,
    token: &str,
    wait_sec: i64,
    ttl_sec: i64,
    owner: &str,
    waiter_pid: &str,
) -> Vec<String> {
    vec![
        "-w".to_owned(),
        wait_sec.to_string(),
        lock.to_owned(),
        "sh".to_owned(),
        "-c".to_owned(),
        HOLDER_SCRIPT.to_owned(),
        "awm-lock".to_owned(),
        owner_path(lock),
        release_path(lock, token),
        token.to_owned(),
        ttl_sec.to_string(),
        clean_owner(owner),
        waiter_pid.to_owned(),
    ]
}

/// The owner file.
#[derive(Debug, Clone, PartialEq)]
pub struct Owner {
    pub token: String,
    pub pid: Option<i64>,
    pub owner: String,
    pub since: Option<String>,
    pub ttl: Option<i64>,
}

impl Owner {
    pub fn to_json(&self) -> Value {
        json!({
            "token": self.token,
            "pid": self.pid,
            "owner": self.owner,
            "since": self.since,
            "ttl": self.ttl,
        })
    }
}

/// `None` for an empty file or one without a token.
pub fn parse_owner(text: &str) -> Option<Owner> {
    let out = fields(text)?;
    Some(Owner {
        token: out.get("token").filter(|t| !t.is_empty())?.to_string(),
        pid: parse_int(out.get("pid")).filter(|&n| n != 0),
        owner: out.get("owner").copied().unwrap_or_default().to_owned(),
        since: out.get("since").map(|&s| s.to_owned()),
        ttl: parse_int(out.get("ttl")).filter(|&n| n != 0),
    })
}

/// `1. owner=<label> waiting since=<iso>; 2. ...`, `empty` without tickets.
pub fn describe_queue(queue: &[Entry]) -> String {
    if queue.is_empty() {
        return "empty".to_owned();
    }
    let line = |e: &Entry| {
        let mut out = format!("{}. ", e.position);
        if !e.ticket.owner.is_empty() {
            out.push_str(&format!("owner={} ", e.ticket.owner));
        }
        out.push_str(e.state);
        if let Some(since) = &e.ticket.since {
            out.push_str(&format!(" since={since}"));
        }
        out
    };
    queue.iter().map(line).collect::<Vec<_>>().join("; ")
}

/// `owner=<label> pid=<n> since=<iso> token=<token>`.
pub fn describe_owner(owner: Option<&Owner>) -> String {
    let Some(o) = owner else {
        return "a plain flock user (no owner file)".to_owned();
    };
    let mut out = String::new();
    if !o.owner.is_empty() {
        out.push_str(&format!("owner={} ", o.owner));
    }
    if let Some(pid) = o.pid {
        out.push_str(&format!("pid={pid} "));
    }
    if let Some(since) = o.since.as_ref().filter(|s| !s.is_empty()) {
        out.push_str(&format!("since={since} "));
    }
    out + &format!("token={}", o.token)
}

/// `45s` / `3m05s` / `2h07m` since the ISO time, `''` when it is not one.
pub fn format_age(since: &str, now: i64) -> String {
    let Some(t) = js::date_parse(since) else {
        return String::new();
    };
    let s = (now - t).div_euclid(1000).max(0);
    if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m{:02}s", s / 60, s % 60)
    } else {
        format!("{}h{:02}m", s / 3600, s % 3600 / 60)
    }
}

// --- Server project leases ---

pub const DEFAULT_LEASE_NAME: &str = "merge-deploy";
pub const LEASE_TTL_MIN_SEC: i64 = 10;
pub const LEASE_TTL_MAX_SEC: i64 = 7200;
/// One acquire long-poll lasts at most this long on the server.
pub const LEASE_POLL_MAX_SEC: i64 = 120;
/// A queued waiter that does not call acquire again within this long loses its place.
pub const LEASE_WAITER_TTL_SEC: i64 = 180;

/// `^[a-z0-9][a-z0-9._-]{0,63}$`, the server's rule.
pub fn is_lease_name(name: &str) -> bool {
    let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (1..=64).contains(&name.len())
        && plain(name.as_bytes()[0])
        && name.bytes().all(|b| plain(b) || b"._-".contains(&b))
}

pub fn clamp_lease_ttl(sec: i64) -> i64 {
    sec.clamp(LEASE_TTL_MIN_SEC, LEASE_TTL_MAX_SEC)
}

#[derive(Debug, Clone, PartialEq)]
pub struct LeaseToken {
    pub project_id: String,
    /// Without the secret.
    pub agent_id: String,
    pub name: String,
}

impl std::fmt::Display for LeaseToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "lease:{}:{}:{}",
            self.project_id, self.agent_id, self.name
        )
    }
}

/// `None` for anything else than a lease token (the token of a file lock is hex).
pub fn parse_lease_token(token: &str) -> Option<LeaseToken> {
    let mut parts = token.strip_prefix("lease:")?.splitn(3, ':');
    let mut id = || {
        let id = parts.next()?;
        (!id.is_empty() && !id.contains(js::is_space)).then(|| id.to_owned())
    };
    let (project_id, agent_id) = (id()?, id()?);
    let name = parts.next().filter(|n| is_lease_name(n))?.to_owned();
    Some(LeaseToken {
        project_id,
        agent_id,
        name,
    })
}

fn ref_name(e: &Value) -> String {
    let name = e["agent"].get("name").filter(|n| js::truthy(n));
    template(name.or_else(|| e.get("agentId")))
}

/// `agent=<name> task=<key> note=<text> since=<iso> expires=<iso>`, `nobody` for null.
pub fn describe_lease_holder(holder: &Value) -> String {
    if !js::truthy(holder) {
        return "nobody".to_owned();
    }
    let mut out = format!("agent={}", ref_name(holder));
    for (label, key) in [("task", "taskKey"), ("note", "note")] {
        if js::truthy(&holder[key]) {
            out.push_str(&format!(" {label}={}", js::string(&holder[key])));
        }
    }
    out + &format!(
        " since={} expires={}",
        template(holder.get("acquiredAt")),
        template(holder.get("expiresAt"))
    )
}

/// `1. <agent> [task] since=<iso>; 2. ...`, `empty` without waiters.
pub fn describe_lease_queue(queue: &Value) -> String {
    let Some(queue) = queue.as_array().filter(|q| !q.is_empty()) else {
        return "empty".to_owned();
    };
    let line = |w: &Value| {
        let task = if js::truthy(&w["taskKey"]) {
            format!(" task={}", js::string(&w["taskKey"]))
        } else {
            String::new()
        };
        format!(
            "{}. {}{task} since={}",
            template(w.get("position")),
            ref_name(w),
            template(w.get("enqueuedAt"))
        )
    };
    queue.iter().map(line).collect::<Vec<_>>().join("; ")
}

/// The message of an acquire that ran out of --wait.
pub fn describe_lease_busy(state: &Value, position: &Value, wait_sec: i64) -> String {
    let place = if js::truthy(position) {
        let waiters = state["queue"].as_array().map_or(0, Vec::len);
        format!("queue position {} of {waiters}", js::string(position))
    } else {
        "not queued".to_owned()
    };
    format!(
        "not acquired within {wait_sec}s: lease {} held by {}; {place}; run acquire again within {LEASE_WAITER_TTL_SEC}s to keep your place",
        template(state.get("name")),
        describe_lease_holder(&state["holder"])
    )
}

/// `Number(text)`, NaN when it is not a number.
pub fn js_number(text: &str) -> f64 {
    let text = js::trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            let signed = digits.starts_with(['+', '-']);
            return u64::from_str_radix(digits, radix)
                .ok()
                .filter(|_| !signed)
                .map_or(f64::NAN, |n| n as f64);
        }
    }
    match text.trim_start_matches(['+', '-']) {
        "Infinity" if text.len() <= 9 => {
            if text.starts_with('-') {
                f64::NEG_INFINITY
            } else {
                f64::INFINITY
            }
        }
        // Rust also reads `inf` and `nan`.
        _ if text.contains(|c: char| c.is_ascii_alphabetic() && !matches!(c, 'e' | 'E')) => {
            f64::NAN
        }
        _ => text.parse().unwrap_or(f64::NAN),
    }
}

/// `Date.parse` of an HTTP date (`Thu, 01 Jan 2026 00:00:20 GMT`), the one form servers send in Retry-After.
fn http_date(text: &str) -> Option<i64> {
    const MONTHS: &str = "JanFebMarAprMayJunJulAugSepOctNovDec";
    let parts: Vec<&str> = js::trim(text).split(' ').collect();
    let [_, day, month, year, time, "GMT"] = parts[..] else {
        return None;
    };
    let month = MONTHS.find(month).filter(|i| i % 3 == 0)? / 3 + 1;
    js::date_parse(&format!("{year}-{month:02}-{day}T{time}Z"))
}

/// How long the `hold` renewer waits after its `failures`-th failed call in a row: 5 s doubling up to 60 s, or the
/// server's Retry-After when longer, never more than half of the lease time left; once that ran out, at most 60 s.
pub fn renew_retry_ms(failures: u32, retry_after: Option<&str>, left_ms: f64, now: i64) -> f64 {
    let backoff = (5000.0 * 2f64.powf(f64::from(failures) - 1.0)).min(60_000.0);
    let asked = retry_after.map_or(0.0, |text| {
        let sec = js_number(text);
        if sec.is_finite() {
            sec * 1000.0
        } else {
            let at = js::date_parse(text).or_else(|| http_date(text));
            at.map_or(0.0, |at| (at - now) as f64)
        }
    });
    let most = if left_ms > 0.0 {
        (left_ms / 2.0).max(1000.0)
    } else {
        60_000.0
    };
    backoff.max(asked).min(most)
}

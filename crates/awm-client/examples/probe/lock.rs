//! lock.rs, need.rs, park.rs and js_regex.rs. The `...All` functions answer for a list of arguments at once.

use awm_client::js_regex::JsRegex;
use awm_client::lock::{self, Entry, Ticket};
use awm_client::park::{self, Mapping, ParkRecord, Redactor};
use awm_client::{js, need};
use serde_json::{Value, json};

use crate::Outcome;

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_owned()
}

fn opt(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn ticket(v: &Value) -> Ticket {
    Ticket {
        pid: v["pid"].as_i64(),
        owner: text(&v["owner"]),
        since: opt(&v["since"]),
        park: v["park"].as_i64().unwrap_or(lock::DEFAULT_PARK_SEC),
        parked: v["parked"] == true,
    }
}

fn state(v: &Value) -> &'static str {
    match v.as_str() {
        Some("waiting") => "waiting",
        Some("parked") => "parked",
        _ => "dead",
    }
}

fn entries(v: &Value) -> Vec<Entry> {
    let entry = |e: &Value| Entry {
        name: text(&e["name"]),
        path: String::new(),
        position: e["position"].as_u64().unwrap_or_default() as usize,
        state: state(&e["state"]),
        ticket: ticket(e),
    };
    v.as_array().into_iter().flatten().map(entry).collect()
}

fn mapping(v: &Value) -> Mapping {
    Mapping {
        session_id: opt(&v["sessionId"]),
        harness_agent_id: opt(&v["harnessAgentId"]),
        task_id: v["taskId"].clone(),
        subtask_id: v["subtaskId"].clone(),
        secrets: v["secrets"]
            .as_array()
            .into_iter()
            .flatten()
            .map(js::string)
            .collect(),
    }
}

/// One pure function of lock.rs.
fn pure(name: &str, a: &[Value]) -> Option<Value> {
    let arg = |i: usize| a.get(i).cloned().unwrap_or_default();
    let s = |i: usize| text(&arg(i));
    let n = |i: usize| arg(i).as_i64().unwrap_or_default();
    Some(match name {
        "constants" => json!({
            "DEFAULT_LOCK": lock::DEFAULT_LOCK,
            "DEFAULT_TTL_SEC": lock::DEFAULT_TTL_SEC,
            "MAX_TTL_SEC": lock::MAX_TTL_SEC,
            "DEFAULT_WAIT_SEC": lock::DEFAULT_WAIT_SEC,
            "MAX_WAIT_SEC": lock::MAX_WAIT_SEC,
            "QUEUE_STALE_SEC": lock::QUEUE_STALE_SEC,
            "DEFAULT_PARK_SEC": lock::DEFAULT_PARK_SEC,
            "MAX_PARK_SEC": lock::MAX_PARK_SEC,
            "HOLDER_SCRIPT": lock::HOLDER_SCRIPT,
            "DEFAULT_LEASE_NAME": lock::DEFAULT_LEASE_NAME,
            "LEASE_TTL_MIN_SEC": lock::LEASE_TTL_MIN_SEC,
            "LEASE_TTL_MAX_SEC": lock::LEASE_TTL_MAX_SEC,
            "LEASE_POLL_MAX_SEC": lock::LEASE_POLL_MAX_SEC,
            "LEASE_WAITER_TTL_SEC": lock::LEASE_WAITER_TTL_SEC,
        }),
        "lockPaths" => json!({
            "owner": lock::owner_path(&s(0)),
            "release": lock::release_path(&s(0), &s(1)),
            "queue": lock::queue_dir(&s(0)),
        }),
        "isTicketName" => lock::is_ticket_name(&s(0)).into(),
        "ticketName" => lock::ticket_name(n(0), &s(1)).into(),
        "formatTicket" => lock::format_ticket(&ticket(&arg(0))).into(),
        "parseTicket" => lock::parse_ticket(&s(0)).map_or(Value::Null, |t| {
            json!({"pid": t.pid, "owner": t.owner, "since": t.since, "park": t.park, "parked": t.parked})
        }),
        "ticketState" => {
            let t = Some(arg(0)).filter(|t| !t.is_null()).map(|t| ticket(&t));
            let (now, mtime) = (n(1), arg(2).as_f64().unwrap_or_default());
            lock::ticket_state(t.as_ref(), now, mtime, |pid| pid == 1).into()
        }
        "mayTry" => lock::may_try(&entries(&arg(0)), &s(1), arg(2) == true).into(),
        "onlyParkedAhead" => lock::only_parked_ahead(&entries(&arg(0)), &s(1)).into(),
        "cleanOwner" => lock::clean_owner(&s(0)).into(),
        "holderArgs" => {
            let o = arg(0);
            lock::holder_args(
                &text(&o["lock"]),
                &text(&o["token"]),
                o["waitSec"].as_i64().unwrap_or_default(),
                o["ttlSec"].as_i64().unwrap_or_default(),
                &text(&o["owner"]),
                &text(&o["waiterPid"]),
            )
            .into()
        }
        "parseOwner" => lock::parse_owner(&s(0)).map_or(Value::Null, |o| o.to_json()),
        "describeOwner" => lock::describe_owner(lock::parse_owner(&s(0)).as_ref()).into(),
        "describeQueue" => lock::describe_queue(&entries(&arg(0))).into(),
        "formatAge" => lock::format_age(&s(0), n(1)).into(),
        "isLeaseName" => lock::is_lease_name(&s(0)).into(),
        "clampLeaseTtl" => lock::clamp_lease_ttl(n(0)).into(),
        "parseLeaseToken" => lock::parse_lease_token(&s(0)).map_or(Value::Null, |t| {
            assert_eq!(t.to_string(), s(0));
            json!({"projectId": t.project_id, "agentId": t.agent_id, "name": t.name})
        }),
        "formatLeaseToken" => {
            let o = arg(0);
            lock::LeaseToken {
                project_id: text(&o["projectId"]),
                agent_id: text(&o["agentId"]),
                name: text(&o["name"]),
            }
            .to_string()
            .into()
        }
        "describeLeaseHolder" => lock::describe_lease_holder(&arg(0)).into(),
        "describeLeaseQueue" => lock::describe_lease_queue(&arg(0)).into(),
        "describeLeaseBusy" => lock::describe_lease_busy(&arg(0), &arg(1), n(2)).into(),
        "renewRetryMs" => {
            let o = arg(0);
            let left = o["leftMs"].as_f64().unwrap_or_default();
            let failures = o["failures"].as_u64().unwrap_or_default() as u32;
            let now = o["now"].as_i64().unwrap_or_default();
            lock::renew_retry_ms(failures, o["retryAfter"].as_str(), left, now).into()
        }
        "Number" => Some(lock::js_number(&s(0)))
            .filter(|n| n.is_finite())
            .into(),
        _ => return None,
    })
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| text(&arg(i));
    let list = |i: usize| arg(i).as_array().cloned().unwrap_or_default();
    Some(match name {
        // [[name, args], ...]
        "lockAll" => {
            let one = |c: &Value| {
                let args = c[1].as_array().cloned().unwrap_or_default();
                pure(&text(&c[0]), &args).unwrap_or_else(|| panic!("unknown function {}", c[0]))
            };
            Ok(Some(list(0).iter().map(one).collect::<Vec<_>>().into()))
        }
        // patterns, texts -> per pattern the answers, or null when it is refused
        "regexAll" => {
            let texts = list(1);
            let one = |p: &Value| match JsRegex::new(&text(p)) {
                Ok(re) => texts.iter().map(|t| re.is_match(&text(t))).collect(),
                Err(_) => Value::Null,
            };
            Ok(Some(list(0).iter().map(one).collect::<Vec<_>>().into()))
        }
        "leaseNeed" => {
            need::lease_need(&s(0), args.get(1).and_then(Value::as_str)).map(|r| Some(r.to_json()))
        }
        "redactAll" => {
            let redactor = Redactor::new(&s(0), &mapping(&arg(1)));
            let one = |t: &Value| Value::from(redactor.redact(&text(t)));
            Ok(Some(list(2).iter().map(one).collect::<Vec<_>>().into()))
        }
        "findAgent" => {
            let m = park::find_agent(&s(0));
            let mut out = json!({});
            for (key, value) in [
                ("sessionId", m.session_id.into()),
                ("harnessAgentId", m.harness_agent_id.into()),
                ("taskId", m.task_id),
                ("subtaskId", m.subtask_id),
                ("secrets", Value::from(m.secrets)),
            ] {
                if !value.is_null() {
                    out[key] = value;
                }
            }
            Ok(Some(out))
        }
        "liveWait" => Ok(Some(park::live_wait(&s(0)).unwrap_or(0).into())),
        // What claiming and releasing answer and leave behind.
        "claimWait" => {
            let first = park::claim_wait(&s(0)).unwrap_or(0);
            let mine = park::live_wait(&s(0)) == Some(std::process::id().into());
            if arg(1) == true {
                park::release_wait(&s(0));
            }
            Ok(Some(json!([first, mine])))
        }
        "releaseWait" => {
            park::release_wait(&s(0));
            Ok(None)
        }
        "beat" => Ok(Some(park::beat(&s(0), &s(1)).unwrap_or_default())),
        "parkAndEnd" => {
            let o = arg(0);
            let record = park::park(
                "tag",
                ParkRecord {
                    agent: text(&o["agent"]),
                    mapping: mapping(&o["mapping"]),
                    task: opt(&o["task"]),
                    subtask: opt(&o["subtask"]),
                    kind: text(&o["kind"]),
                    target: text(&o["target"]),
                    resume: opt(&o["resume"]),
                    deadline: o["deadline"].as_i64().unwrap_or_default(),
                },
            );
            record.end();
            record.end();
            Ok(None)
        }
        _ => return None,
    })
}

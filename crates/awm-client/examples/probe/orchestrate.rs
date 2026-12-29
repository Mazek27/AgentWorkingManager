//! orchestrate.rs, delegate.rs and what resume.rs keeps about worktrees. Arguments as in JavaScript.

use awm_client::orchestrate::{self as orc, Candidate, Plan, StatusExtras};
use awm_client::{delegate, js, resume};
use serde_json::{Map, Value, json};

use crate::Outcome;

fn candidate(v: &Value) -> Candidate {
    let text = |k: &str| v[k].as_str().unwrap_or_default().to_owned();
    Candidate {
        id: text("id"),
        kind: text("kind"),
        model: text("model"),
    }
}

fn plan_json(p: &Plan) -> Value {
    let by_key = |f: &dyn Fn(&str) -> Value| -> Value {
        Map::from_iter(orc::GROUPS.map(|(k, _)| (k.to_owned(), f(k)))).into()
    };
    json!({
        "groups": by_key(&|k| p.group(k).to_vec().into()),
        "counts": by_key(&|k| p.count(k).into()),
        "total": p.total,
        "running": p.running,
        "max": p.max,
        "slots": p.slots,
        "batch": p.batch,
        "launch": p.launch,
    })
}

/// A plan as `planWave` answered it.
fn plan_of(v: &Value) -> Plan {
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    Plan {
        groups: orc::GROUPS.map(|(k, _)| list(&v["groups"][k])),
        total: v["total"].as_u64().unwrap_or_default() as usize,
        running: v["running"].as_i64().unwrap_or_default(),
        max: v["max"].as_i64().unwrap_or_default(),
        slots: v["slots"].as_i64().unwrap_or_default(),
        batch: v["batch"].as_i64(),
        launch: list(&v["launch"]),
    }
}

pub fn call(name: &str, args: &[Value]) -> Option<Outcome> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    let s = |i: usize| args.get(i).and_then(Value::as_str).unwrap_or_default();
    let list = |i: usize| arg(i).as_array().cloned().unwrap_or_default();
    let now = |v: &Value| v.as_i64().unwrap_or_else(js::now_ms);
    let text = |v: &Value, k: &str, d: &str| v[k].as_str().unwrap_or(d).to_owned();
    Some(Ok(Some(match name {
        "parseTaskIds" => orc::parse_task_ids(s(0)).into(),
        "positiveInt" => match arg(0).as_str() {
            None => arg(2),
            Some(v) => return Some(orc::positive_int(v, s(1)).map(|n| Some(n.into()))),
        },
        "findMilestone" => return Some(Ok(orc::find_milestone(&arg(0), s(1)).cloned())),
        "groupOf" => orc::group_of(&arg(0)).into(),
        "kindDecision" => {
            let (kind, reason) = orc::kind_decision(&arg(0), arg(1).as_str().unwrap_or("auto"));
            json!({ "kind": kind, "reason": reason })
        }
        "applyOpusGuard" => {
            let o = arg(0);
            let launch = o["launch"].as_array().cloned().unwrap_or_default();
            let candidates: Vec<Candidate> = launch.iter().map(candidate).collect();
            let kinds: Vec<&str> = o["runningKinds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let guard = orc::apply_opus_guard(
                &candidates,
                &kinds,
                o["runningFlatOpus"].as_u64().unwrap_or_default() as usize,
                o["model"].as_str().unwrap_or("opus"),
                o["confirm"] == true,
            );
            json!({
                "launch": guard.kept.iter().map(|i| launch[*i].clone()).collect::<Vec<_>>(),
                "heldForOpus": guard.held,
                "opusWarning": guard.warning,
            })
        }
        "planWave" => {
            let o = arg(1);
            let max = o["max"].as_i64().unwrap_or(orc::DEFAULT_MAX);
            plan_json(&orc::plan_wave(
                &list(0),
                max,
                o["batch"].as_i64(),
                o["running"].as_i64(),
            ))
        }
        "questionAge" => orc::question_age(&arg(0), now(&arg(1))).into(),
        "scopeQuestions" => orc::scope_questions(&plan_of(&arg(0)), &arg(1)).into(),
        "renderStatus" => {
            let o = arg(2);
            let questions = o.get("questions").map(|q| q.as_array().map(Vec::as_slice));
            let extras = StatusExtras {
                questions,
                kind_of: None,
                deploy: o.get("deploy").filter(|d| !d.is_null()),
            };
            orc::render_status(&plan_of(&arg(0)), s(1), now(&o["now"]), &extras).into()
        }
        "buildPrompt" => {
            let o = arg(0);
            let dod = o.get("dod").cloned().unwrap_or_else(|| json!([]));
            return Some(
                orc::build_prompt(
                    &o["task"],
                    &o["briefPath"],
                    &text(&o, "branch", ""),
                    &text(&o, "kind", "nested"),
                    &o["detail"],
                    &dod,
                )
                .map(|p| Some(p.into())),
            );
        }
        "briefSkeleton" => {
            let o = arg(0);
            orc::brief_skeleton(
                &text(&o, "scope", "<milestone or task list>"),
                &text(&o, "lock", awm_client::lock::DEFAULT_LOCK),
                &text(&o, "project", "<project>"),
                &text(&o, "deploy", "ticket"),
            )
            .into()
        }
        "parseState" => return Some(orc::parse_state(&arg(0)).map(Some)),
        "mergeState" => {
            let now = arg(2)
                .as_str()
                .map_or_else(|| js::to_iso(js::now_ms()), str::to_owned);
            orc::merge_state(&arg(0), &arg(1), &now)
        }
        "classifyResume" => {
            return Some(
                orc::classify_resume(&arg(0), &list(1), now(&arg(2))).map(|r| Some(r.into())),
            );
        }
        "renderResume.wave" => orc::render_resume(&arg(0), &list(1)).into(),
        "buildBrief" => {
            let o = arg(0);
            return Some(
                delegate::build_brief(
                    &o["task"],
                    &o["subtask"],
                    &text(&o, "role", ""),
                    &text(&o, "project", ""),
                    o["full"] == true,
                )
                .map(|b| Some(b.into())),
            );
        }
        "pickSubtask" => return Some(delegate::pick_subtask(&arg(0), s(1)).map(Some)),
        "orphanedTasks" => resume::orphaned_tasks(&arg(0)).into(),
        "dirtyWorktrees" => resume::dirty_worktrees(&list(0), &arg(1)).into(),
        _ => return None,
    })))
}

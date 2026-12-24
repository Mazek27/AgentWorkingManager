//! Tool-level tests of the AWM-751 groups: questions, leases, reservations, numbers, comments, decisions, documents.
//! Driven through the real registry and call wrapper, like `mcp.test.ts`.

use crate::mcp::McpCaller;
use crate::mcp::registry::registry;
use crate::mcp::wrapper::call_tool;
use awm_core::services::Services;
use awm_core::services::agents::{AgentsService, RegisterOptions};
use awm_core::services::context::{Actor, ServiceContext};
use awm_core::services::decisions::DecisionsService;
use awm_core::services::documents::DocumentsService;
use awm_core::services::projects::ProjectsService;
use awm_core::services::questions::QuestionsService;
use awm_core::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_b::RegisterAgentInput;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

struct Fx {
    s: Arc<Services>,
    agent: String,
    project: String,
    task: String,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let s = Services::new(ServiceContext::new(db, awm_core::events::EventBus::new())).start();
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": "a", "project": "p"})).unwrap();
    let a = s
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await
        .unwrap()
        .agent;
    let t = s
        .get::<TasksService>()
        .create(
            serde_json::from_value(json!({"title": "T", "projectId": a.project_id, "status": "in_progress", "agentId": a.id}))
                .unwrap(),
            &Actor::default(),
            CreateOpts::default(),
        )
        .await
        .unwrap();
    Fx {
        agent: a.id,
        project: a.project_id,
        task: t.task.id,
        s,
    }
}

async fn call_with(
    s: &Arc<Services>,
    name: &str,
    args: Value,
    cancel: CancellationToken,
) -> (bool, Value) {
    let r = call_tool(
        s.clone(),
        McpCaller::default(),
        registry().get(name).cloned(),
        name,
        args.as_object().cloned(),
        cancel,
    )
    .await;
    (
        r.is_error == Some(true),
        r.structured_content.unwrap_or(Value::Null),
    )
}

impl Fx {
    async fn call(&self, name: &str, mut args: Value) -> (bool, Value) {
        args["agentId"] = json!(self.agent);
        call_with(&self.s, name, args, CancellationToken::new()).await
    }
}

#[tokio::test]
async fn question_ask_wait_cancel() {
    let f = fx().await;
    let (err, q) = f
        .call("ask_human", json!({"taskId": f.task, "question": "which?"}))
        .await;
    assert!(!err, "{q}");
    assert_eq!(q["status"], "open");
    let qid = q["questionId"].as_str().unwrap();

    // timeout 0: the open question comes back at once, timedOut
    let (_, w) = f
        .call(
            "wait_for_answer",
            json!({"questionId": qid, "timeoutSec": 0}),
        )
        .await;
    assert_eq!(
        (w["status"].as_str(), w["timedOut"].as_bool()),
        (Some("open"), Some(true))
    );

    // a short wait times out with the normal result
    let t = Instant::now();
    let (_, w) = f
        .call(
            "wait_for_answer",
            json!({"questionId": qid, "timeoutSec": 1}),
        )
        .await;
    assert_eq!(w["timedOut"], true);
    assert!(t.elapsed() >= Duration::from_millis(900));

    let (err, c) = f
        .call(
            "cancel_question",
            json!({"questionId": qid, "reason": " moot "}),
        )
        .await;
    assert!(!err, "{c}");
    assert_eq!(c["status"], "cancelled");
    let (_, w) = f
        .call(
            "wait_for_answer",
            json!({"questionId": qid, "timeoutSec": 5}),
        )
        .await;
    assert_eq!(
        (w["status"].as_str(), w["timedOut"].as_bool()),
        (Some("cancelled"), Some(false))
    );
}

#[tokio::test]
async fn a_live_grant_answers_ask_human_without_a_question() {
    let f = fx().await;
    let decisions = f.s.get::<DecisionsService>();
    let grant = async |project: &str, topic: &str| {
        let input = serde_json::from_value(
            json!({"topic": topic, "limits": "max 5 USD", "validUntil": "2999-01-01T00:00:00Z"}),
        )
        .unwrap();
        decisions
            .create_grant(project, input, &Actor::default(), false)
            .await
            .unwrap()
    };
    let ask_text = async |text: &str, topic: Option<&str>| {
        let mut args = json!({"taskId": f.task, "question": text});
        if let Some(t) = topic {
            args["topic"] = json!(t);
        }
        let (err, out) = f.call("ask_human", args).await;
        assert!(!err, "{out}");
        out
    };
    // A new text each time: a repeat of an open question is answered as a duplicate.
    let n = std::cell::Cell::new(0);
    let ask = async |topic: Option<&str>| {
        n.set(n.get() + 1);
        ask_text(&format!("may I, part {}?", n.get()), topic).await
    };
    let questions = async || {
        f.s.get::<QuestionsService>()
            .list_for_task(&f.task)
            .await
            .unwrap()
            .len()
    };
    let other: RegisterAgentInput =
        serde_json::from_value(json!({"name": "b", "project": "q"})).unwrap();
    let other =
        f.s.get::<AgentsService>()
            .register(other, RegisterOptions::default())
            .await
            .unwrap()
            .agent
            .project_id;

    // Already open before the grant exists: the granted repeat below is not answered as a duplicate of it.
    let open = ask_text("may I?", Some("run-budget")).await;
    assert_eq!(open["status"], "open");
    let live = grant(&f.project, "run-budget").await;
    grant(&other, "elsewhere").await;
    let out = ask_text("may I?", Some(" run-budget ")).await;
    assert_eq!(out["granted"], true, "{out}");
    assert_eq!(out["grant"]["limits"], "max 5 USD");
    assert_eq!(out.get("questionId"), None);
    assert_eq!(out.get("duplicateOf"), None);
    assert_eq!(questions().await, 1);
    // Out of the way of the 5 open questions limit below.
    let args = json!({"questionId": open["questionId"], "reason": "settled"});
    assert!(!f.call("cancel_question", args).await.0);

    // Another topic, no topic and another project's grant ask as before.
    for topic in [Some("Run-Budget"), None, Some("elsewhere")] {
        assert_eq!(ask(topic).await["status"], "open");
    }
    assert_eq!(questions().await, 4);

    decisions
        .revoke_grant(&live.id, &Actor::default(), false)
        .await
        .unwrap();
    assert_eq!(ask(Some("run-budget")).await["status"], "open");

    let expired = grant(&f.project, "deploy").await;
    awm_db::query(awm_db::sqlx::AssertSqlSafe(format!(
        "UPDATE decisions SET valid_until = '2020-01-01T00:00:00Z' WHERE id = '{}'",
        expired.id
    )))
    .execute(f.s.ctx().db.pool())
    .await
    .unwrap();
    assert_eq!(ask(Some("deploy")).await["status"], "open");
    assert_eq!(questions().await, 6);
}

/// Owner away: the project setting is the only input, so a subagent gets the same result as its parent.
#[tokio::test]
async fn away_a_subagent_gets_the_same_result_as_its_parent() {
    let f = fx().await;
    // Registered as the plugin does it for a subagent: the MCP tool has no `parentAgentId`.
    let sub =
        json!({"name": "a/sub-1", "project": "p", "role": "implementer", "parentAgentId": f.agent});
    let child =
        f.s.get::<AgentsService>()
            .register(
                serde_json::from_value(sub).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
            .id;
    assert_ne!(child, f.agent);
    let (_, t) = f
        .call(
            "add_subtasks",
            json!({"taskId": f.task, "titles": ["step"]}),
        )
        .await;
    let step = t["subtasks"][0]["id"].as_str().expect("subtask id");
    f.s.get::<ProjectsService>()
        .update(
            &f.project,
            serde_json::from_value(json!({"ownerAway": {"until": null}})).unwrap(),
            &Actor::default(),
            Default::default(),
        )
        .await
        .unwrap();
    let ask = |agent: &str, extra: Value| {
        let mut a = json!({"taskId": f.task, "agentId": agent, "question": "which?", "options": ["A", "B"],
            "recommended": "A", "ifNoAnswer": "go on with A"});
        for (k, v) in extra.as_object().unwrap() {
            a[k] = v.clone();
        }
        call_with(&f.s, "ask_human", a, CancellationToken::new())
    };
    let bare = |mut v: Value| {
        v.as_object_mut().unwrap().remove("questionId").unwrap();
        v.as_object_mut().unwrap().remove("duplicateOf");
        v
    };
    let (e1, parent) = ask(&f.agent, json!({"kind": "decision"})).await;
    let (e2, kid) = ask(&child, json!({"kind": "decision", "subtaskId": step})).await;
    assert!(!e1 && !e2, "{parent} {kid}");
    // The child repeats its parent's question: it gets that one back.
    assert_eq!(
        (&kid["questionId"], &kid["duplicateOf"]),
        (&parent["questionId"], &parent["questionId"])
    );
    assert_eq!(parent.get("duplicateOf"), None);
    let (_, w) = f
        .call("wait_for_answer", json!({"questionId": kid["questionId"]}))
        .await;
    assert_eq!(
        (&w["answer"], &w["timedOut"], &w["provisional"]),
        (&json!("A"), &json!(false), &json!("pending"))
    );
    assert_eq!(bare(parent.clone()), bare(kid.clone()));
    assert_eq!(
        bare(parent),
        json!({"taskId": f.task, "status": "answered", "away": true, "proceedWith": "A"})
    );
    // Only the human settles it: no tool does, whoever calls.
    for agent in [&f.agent, &child] {
        let a = json!({"questionId": kid["questionId"], "agentId": agent, "reason": "mine"});
        let (err, r) = call_with(&f.s, "cancel_question", a, CancellationToken::new()).await;
        assert!(err, "{r}");
    }
    let (_, w) = f
        .call("wait_for_answer", json!({"questionId": kid["questionId"]}))
        .await;
    assert_eq!(w["provisional"], "pending");
    // Not one that proceeds: both get the same open question and hint.
    let (_, parent) = ask(&f.agent, json!({"kind": "approval"})).await;
    let (_, kid) = ask(&child, json!({"kind": "approval", "subtaskId": step})).await;
    assert_eq!(bare(parent.clone()), bare(kid));
    assert_eq!(
        bare(parent),
        json!({"taskId": f.task, "status": "open", "away": true, "hint": super::AWAY_HINT})
    );
    let (err, r) = ask(&child, json!({"recommended": "C"})).await;
    assert!(err, "{r}");
}

#[tokio::test]
async fn cancelling_the_call_ends_a_running_wait_promptly() {
    let f = fx().await;
    let (_, q) = f
        .call("ask_human", json!({"taskId": f.task, "question": "which?"}))
        .await;
    let qid = q["questionId"].as_str().unwrap().to_owned();
    let cancel = CancellationToken::new();
    let (s, agent, c2) = (f.s.clone(), f.agent.clone(), cancel.clone());
    let h = tokio::spawn(async move {
        call_with(
            &s,
            "wait_for_answer",
            json!({"questionId": qid, "timeoutSec": 50, "agentId": agent}),
            c2,
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let t = Instant::now();
    cancel.cancel();
    let (err, w) = tokio::time::timeout(Duration::from_secs(5), h)
        .await
        .expect("wait ended")
        .unwrap();
    assert!(!err, "{w}");
    assert_eq!(w["timedOut"], true);
    assert!(t.elapsed() < Duration::from_secs(3));
}

#[tokio::test]
async fn ask_human_rejects_a_bad_question() {
    let f = fx().await;
    let (err, _) = f
        .call("ask_human", json!({"taskId": f.task, "question": ""}))
        .await;
    assert!(err);
}

#[tokio::test]
async fn lease_acquire_queue_timeout_renew_release() {
    let f = fx().await;
    let (err, a) = f
        .call(
            "acquire_lease",
            json!({"name": "merge-deploy", "taskId": f.task}),
        )
        .await;
    assert!(!err, "{a}");
    assert_eq!(a["acquired"], true);

    // a second agent waits: long poll ends with the normal not-acquired result at its timeout
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": "b", "project": "p"})).unwrap();
    let b =
        f.s.get::<AgentsService>()
            .register(input, RegisterOptions::default())
            .await
            .unwrap()
            .agent;
    let t = Instant::now();
    let (err, w) = call_with(
        &f.s,
        "acquire_lease",
        json!({"name": "merge-deploy", "wait": true, "timeoutSec": 1, "agentId": b.id}),
        CancellationToken::new(),
    )
    .await;
    assert!(!err, "{w}");
    assert_eq!(
        (w["acquired"].as_bool(), w["position"].as_u64()),
        (Some(false), Some(1))
    );
    assert!(t.elapsed() >= Duration::from_millis(900));

    // the same wait ends at once when the call is cancelled (shutdown / client gone)
    let cancel = CancellationToken::new();
    let (s, bid, c2) = (f.s.clone(), b.id.clone(), cancel.clone());
    let h = tokio::spawn(async move {
        call_with(
            &s,
            "acquire_lease",
            json!({"name": "merge-deploy", "wait": true, "timeoutSec": 50, "agentId": bid}),
            c2,
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    cancel.cancel();
    let (err, w) = tokio::time::timeout(Duration::from_secs(5), h)
        .await
        .expect("long poll ended")
        .unwrap();
    assert!(!err && w["acquired"] == false, "{w}");

    let (err, r) = f
        .call(
            "renew_lease",
            json!({"name": "merge-deploy", "ttlSeconds": 600}),
        )
        .await;
    assert!(!err, "{r}");
    let (_, r) = f
        .call("release_lease", json!({"name": "merge-deploy"}))
        .await;
    assert_eq!(r["released"], true);
    let (_, r) = f
        .call("release_lease", json!({"name": "merge-deploy"}))
        .await;
    assert_eq!(r["released"], false);
}

#[tokio::test]
async fn paths_and_numbers() {
    let f = fx().await;
    let (err, r) = f
        .call(
            "reserve_paths",
            json!({"taskId": f.task, "paths": ["src/a.rs", "docs/"]}),
        )
        .await;
    assert!(!err, "{r}");
    assert_eq!(r["reservations"].as_array().unwrap().len(), 2);
    let (_, r) = f
        .call(
            "release_paths",
            json!({"taskId": f.task, "paths": ["src/a.rs"]}),
        )
        .await;
    assert_eq!(r, json!({"released": 1}));

    let (err, n) = f
        .call(
            "reserve_number",
            json!({"counter": "migration", "taskId": f.task, "floor": "0072"}),
        )
        .await;
    assert!(!err, "{n}");
    assert_eq!(n["values"], json!(["0073"]));
    let id = n["reservation"]["id"].as_str().unwrap().to_owned();
    let (_, l) = f.call("list_reservations", json!({})).await;
    assert_eq!(
        l["counters"][0]["reservations"].as_array().unwrap().len(),
        1
    );
    let (err, r) = f
        .call("release_reservation", json!({"reservationId": id}))
        .await;
    assert!(!err, "{r}");
    let (err, _) = f
        .call("release_reservation", json!({"reservationId": "nope"}))
        .await;
    assert!(err);
}

#[tokio::test]
async fn comments_decisions_documents() {
    let f = fx().await;
    let (err, c) = f
        .call(
            "add_comment",
            json!({"taskId": f.task, "body": "hi @nobody"}),
        )
        .await;
    assert!(!err, "{c}");
    assert_eq!(c["unresolvedMentions"], json!(["@nobody"]));
    let cid = c["id"].as_str().unwrap().to_owned();
    let (err, e) = f
        .call("edit_comment", json!({"commentId": cid, "body": "edited"}))
        .await;
    assert!(!err, "{e}");
    let (_, l) = f.call("list_comments", json!({"taskId": f.task})).await;
    assert_eq!(l["total"], 1);
    let (_, d) = f.call("delete_comment", json!({"commentId": cid})).await;
    assert_eq!(d, json!({"commentId": cid, "deleted": true}));

    let (err, p) = f
        .call(
            "propose_decision",
            json!({"projectId": f.project, "title": "Use X", "decision": "We use X"}),
        )
        .await;
    assert!(!err, "{p}");
    assert_eq!(p["status"], "proposed");
    let n = p["number"].clone();
    let (_, v) = f
        .call(
            "vote_decision",
            json!({"projectId": f.project, "number": n, "vote": "for"}),
        )
        .await;
    assert_eq!(v["votes"]["for"], 1);
    let (_, v) = f
        .call(
            "vote_decision",
            json!({"projectId": f.project, "number": n, "vote": "none"}),
        )
        .await;
    assert_eq!(v["votes"]["for"], 0);
    let (_, l) = f
        .call("list_decisions", json!({"projectId": f.project}))
        .await;
    assert_eq!(l["decisions"][0]["title"], "Use X");

    let body = "a😀b".repeat(3);
    let (err, doc) = f
        .call(
            "attach_document",
            json!({"taskId": f.task, "name": "plan.md", "content": body}),
        )
        .await;
    assert!(!err, "{doc}");
    let did = doc["id"].as_str().unwrap().to_owned();
    let (_, l) = f.call("list_documents", json!({"taskId": f.task})).await;
    assert_eq!(l["documents"].as_array().unwrap().len(), 1);
    // 4 UTF-16 units per "a😀b" (1+2+1): a window of 2 would split the pair after "a": it keeps the pair whole
    let (err, g) = f
        .call("get_document", json!({"documentId": did, "maxChars": 2}))
        .await;
    assert!(!err, "{g}");
    assert_eq!(g["content"], "a");
    assert_eq!(g["totalChars"], 12);
    assert_eq!(g["nextOffset"], 1);
    let (err, _) = f
        .call("get_document", json!({"documentId": did, "offset": 12}))
        .await;
    assert!(err);
}

#[tokio::test]
async fn done_names_the_questions_left_open() {
    let f = fx().await;
    let ask = json!({"agentId": f.agent, "taskId": f.task, "question": "Which colour?"});
    let (_, q) = call_with(&f.s, "ask_human", ask, CancellationToken::new()).await;
    let want = format!(
        "1 question(s) still open: {}. They stay in the owner's inbox; cancel_question any that is moot.",
        q["questionId"].as_str().unwrap()
    );
    let update = async |v: Value| {
        let (err, r) = call_with(&f.s, "update_task", v, CancellationToken::new()).await;
        assert!(!err, "{r}");
        r
    };
    let r = update(json!({"agentId": f.agent, "taskId": f.task, "title": "T2"})).await;
    assert!(r.get("questionsWarning").is_none());
    let r = update(json!({"agentId": f.agent, "taskId": f.task, "status": "done"})).await;
    assert_eq!(r["questionsWarning"], want);
    assert_eq!(r["task"]["openQuestions"], 1);
    let r = update(json!({"agentId": f.agent, "taskIds": [f.task], "status": "done"})).await;
    assert_eq!(r["results"][0]["questionsWarning"], want);
}

#[tokio::test]
async fn get_document_chunks_stay_under_claude_codes_result_limit() {
    let f = fx().await;
    // over the MCP attach limit, so stored through the service (as the upload script does over REST)
    let content = "line \"x\"\n".repeat(7_000);
    let doc =
        f.s.get::<DocumentsService>()
            .attach(
                &f.task,
                serde_json::from_value(json!({"name": "big.md", "content": content})).unwrap(),
                &Actor::default(),
            )
            .await
            .unwrap();
    let id = json!(doc)["id"].clone();
    let (err, g) = f.call("get_document", json!({"documentId": id})).await;
    assert!(!err, "{g}");
    assert_eq!(g["totalChars"], 63_000);
    assert_eq!(g["nextOffset"], 20_000);
    assert!(g.to_string().len() < 50_000, "{}", g.to_string().len());
    let (err, _) = f
        .call(
            "get_document",
            json!({"documentId": id, "maxChars": 45_001}),
        )
        .await;
    assert!(err);
}

#[tokio::test]
async fn an_option_over_the_cap_names_its_length() {
    let f = fx().await;
    let r = call_tool(
        f.s.clone(),
        McpCaller::default(),
        registry().get("ask_human").cloned(),
        "ask_human",
        json!({"taskId": f.task, "question": "which?", "options": ["a", "o".repeat(93)]})
            .as_object()
            .cloned(),
        CancellationToken::new(),
    )
    .await;
    let text = r.content[0].as_text().map(|t| t.text.as_str()).unwrap();
    assert!(
        text.ends_with("options[1] has 93 characters, the cap is 80"),
        "{text}"
    );
}

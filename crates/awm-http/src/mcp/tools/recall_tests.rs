//! recall through the real registry (`mcp.test.ts` "recall").

use crate::mcp::McpCaller;
use crate::mcp::registry::registry;
use crate::mcp::wrapper::call_tool;
use awm_core::services::Services;
use awm_core::services::access::VisibleProjects;
use awm_core::services::agents::{AgentsService, RegisterOptions};
use awm_core::services::context::ServiceContext;
use awm_core::services::search::SearchService;
use awm_db::Db;
use awm_shared::model_b::RegisterAgentInput;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

async fn services() -> Arc<Services> {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    Services::new(ServiceContext::new(db, awm_core::events::EventBus::new())).start()
}

async fn call_raw(s: &Arc<Services>, name: &str, args: Value) -> (bool, Value, String) {
    let r = call_tool(
        s.clone(),
        McpCaller::default(),
        registry().get(name).cloned(),
        name,
        args.as_object().cloned(),
        CancellationToken::new(),
    )
    .await;
    let text = serde_json::to_string(&r.content).unwrap();
    (
        r.is_error == Some(true),
        r.structured_content.unwrap_or(Value::Null),
        text,
    )
}

async fn call(s: &Arc<Services>, name: &str, args: Value) -> Value {
    let (err, v, text) = call_raw(s, name, args).await;
    assert!(!err, "{name}: {text}");
    v
}

#[tokio::test]
async fn finds_tasks_handoffs_and_decisions_with_context_kinds_and_limit() {
    let s = services().await;
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": "rc1", "project": "recall-a"})).unwrap();
    let a = s
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await
        .unwrap()
        .agent;
    let (agent, project) = (a.id, a.project_id);
    let t = call(
        &s,
        "create_task",
        json!({"projectId": project, "agentId": agent, "title": "Quokkaflux pipeline"}),
    )
    .await;
    let tid = t["id"].as_str().unwrap().to_owned();
    call(&s, "claim_task", json!({"taskId": tid, "agentId": agent})).await;
    call(
        &s,
        "update_task",
        json!({"taskId": tid, "agentId": agent, "status": "done",
            "summary": {"changed": "Rebuilt the quokkaflux importer", "remaining": "monitor quokkaflux lag"}}),
    )
    .await;
    call(
        &s,
        "propose_decision",
        json!({"projectId": project, "agentId": agent, "title": "Quokkaflux queue choice",
            "decision": "Use a table as the quokkaflux queue"}),
    )
    .await;
    for i in 0..3 {
        call(
            &s,
            "create_task",
            json!({"projectId": project, "agentId": agent, "title": format!("Quokkaflux extra {i}")}),
        )
        .await;
    }

    let all = call(
        &s,
        "recall",
        json!({"query": "quokkaflux", "projectId": project, "agentId": agent, "limit": 20}),
    )
    .await;
    assert_eq!(all["mode"], "fts");
    let hits = all["hits"].as_array().unwrap();
    let kinds: Vec<_> = hits.iter().map(|h| h["kind"].as_str().unwrap()).collect();
    for k in ["task", "handoff", "decision"] {
        assert!(kinds.contains(&k), "{kinds:?}");
    }
    let blob = all["hits"].to_string();
    assert!(!blob.contains("\\u0002") && !blob.contains('\u{2}'));
    assert!(blob.contains("**"));
    let handoff = hits.iter().find(|h| h["kind"] == "handoff").unwrap();
    assert_eq!(handoff["taskId"], tid);
    assert_eq!(
        handoff["context"],
        json!({"changed": "Rebuilt the quokkaflux importer", "remaining": "monitor quokkaflux lag"})
    );
    assert!(handoff["taskKey"].as_str().unwrap().contains('-'));
    let decision = hits.iter().find(|h| h["kind"] == "decision").unwrap();
    assert_eq!(decision["context"]["number"], 1);
    assert_eq!(decision["context"]["status"], "proposed");
    assert_eq!(
        decision["context"]["decision"],
        "Use a table as the quokkaflux queue"
    );

    let only = call(
        &s,
        "recall",
        json!({"query": "quokkaflux", "kinds": ["handoff"]}),
    )
    .await;
    let only = only["hits"].as_array().unwrap();
    assert!(!only.is_empty() && only.iter().all(|h| h["kind"] == "handoff"));
    let two = call(
        &s,
        "recall",
        json!({"query": "quokkaflux", "projectId": project, "limit": 2}),
    )
    .await;
    assert_eq!(two["hits"].as_array().unwrap().len(), 2);
    // Not every word matches: the retry with any word still finds the task.
    let nl = call(
        &s,
        "recall",
        json!({"query": "what was done about the quokkaflux pipeline last week"}),
    )
    .await;
    assert!(!nl["hits"].as_array().unwrap().is_empty());
    let none = call(&s, "recall", json!({"query": "zzznomatchzzz"})).await;
    assert_eq!(none["hits"], json!([]));
}

#[tokio::test]
async fn rejects_bad_input_and_unknown_projects_find_nothing() {
    let s = services().await;
    let (err, _, text) = call_raw(&s, "recall", json!({"query": "x", "limit": 99})).await;
    assert!(err);
    assert!(
        text.contains("Too big: expected number to be <=20 at limit"),
        "{text}"
    );
    let (err, _, text) = call_raw(&s, "recall", json!({"query": "  "})).await;
    assert!(err);
    assert!(text.contains(">=1 characters at query"), "{text}");
    let r = call(&s, "recall", json!({"query": "x", "projectId": "nope"})).await;
    assert_eq!(r["hits"], json!([]));
}

#[tokio::test]
async fn finds_a_handoff_by_words_only_in_its_retro_or_typed_items() {
    let s = services().await;
    let input: RegisterAgentInput =
        serde_json::from_value(json!({"name": "rc2", "project": "recall-b"})).unwrap();
    let a = s
        .get::<AgentsService>()
        .register(input, RegisterOptions::default())
        .await
        .unwrap()
        .agent;
    let t = call(
        &s,
        "create_task",
        json!({"projectId": a.project_id, "agentId": a.id, "title": "Importer"}),
    )
    .await;
    let tid = t["id"].as_str().unwrap().to_owned();
    call(&s, "claim_task", json!({"taskId": tid, "agentId": a.id})).await;
    call(
        &s,
        "update_task",
        json!({"taskId": tid, "agentId": a.id, "status": "done",
            "summary": {"changed": "Rebuilt the importer",
                "retro": {"friction": ["wombatlatch blocked the build"], "notes": "numbatgate next time"},
                "followUps": [{"title": "dingofix the parser", "why": "bilbyload"}],
                "ownerActions": [{"text": "quollkey rotation"}],
                "notVerified": ["galahview on Safari"]}}),
    )
    .await;

    for word in [
        "wombatlatch",
        "numbatgate",
        "dingofix",
        "bilbyload",
        "quollkey",
        "galahview",
    ] {
        // REST / palette search.
        let query = serde_json::from_value(json!({"q": word, "kinds": ["handoff"]})).unwrap();
        let found = s
            .get::<SearchService>()
            .search(&query, &VisibleProjects::All, false)
            .await
            .unwrap();
        assert_eq!(found.results.len(), 1, "{word}");
        assert_eq!(found.results[0].task_id.as_deref(), Some(tid.as_str()));

        let r = call(&s, "recall", json!({"query": word})).await;
        let hit = &r["hits"][0];
        assert_eq!(hit["kind"], "handoff", "{r}");
        assert_eq!(hit["taskId"], tid);
        assert!(
            hit["snippet"]
                .as_str()
                .unwrap()
                .contains(&format!("**{word}**"))
        );
        assert_eq!(hit["context"]["changed"], "Rebuilt the importer");
    }
}

//! Ported from `search.test.ts` (the keyword cases; the hybrid / vector cases are not ported, ADR-8: the Rust server
//! behaves as Node with `AWM_EMBED=off`, where `hybrid` is the keyword search).

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::context::Actor;
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_a::{Project, Status};
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;

const S: char = SEARCH_MARK_START;
const E: char = SEARCH_MARK_END;

struct Fx {
    ctx: ServiceContext,
    search: Arc<SearchService>,
    tasks: Arc<TasksService>,
    project: Project,
    agent: String,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let services = Services::new(ctx.clone()).start();
    let r = services
        .get::<AgentsService>()
        .register(
            serde_json::from_value(json!({"name": "alice", "project": "demo"})).unwrap(),
            RegisterOptions::default(),
        )
        .await
        .unwrap();
    Fx {
        search: services.get::<SearchService>(),
        tasks: services.get::<TasksService>(),
        ctx,
        project: r.project,
        agent: r.agent.id,
    }
}

impl Fx {
    async fn mk(&self, title: &str, extra: Value) -> String {
        let mut input = json!({"projectId": self.project.id, "title": title});
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        self.tasks
            .create(
                serde_json::from_value(input).unwrap(),
                &Actor::default(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
            .task
            .id
    }

    async fn sql(&self, q: &str, binds: &[&str]) {
        let mut query = awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()));
        for b in binds {
            query = query.bind(b.to_string());
        }
        query.execute(self.ctx.db.pool()).await.unwrap();
    }

    async fn find(&self, q: &str, extra: Value) -> Vec<SearchHit> {
        let mut input = json!({"q": q});
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        let query: SearchQuery = serde_json::from_value(input).unwrap();
        self.search
            .search(&query, &VisibleProjects::All, false)
            .await
            .unwrap()
            .results
    }

    async fn keys(&self, q: &str) -> Vec<String> {
        self.find(q, json!({}))
            .await
            .iter()
            .map(|h| format!("{}:{}", kind_str(&h.kind), h.id))
            .collect()
    }
}

// Ported from search.test.ts "ftsQuery turns words into quoted prefixes and neutralises FTS5 syntax"
#[test]
fn fts_query_quotes_words_and_neutralises_syntax() {
    assert_eq!(
        fts_query("deploy proxy", false).as_deref(),
        Some("\"deploy\"* \"proxy\"*")
    );
    assert_eq!(
        fts_query("a OR \"b\" -c NEAR(x)", false).as_deref(),
        Some("\"a\"* \"OR\"* \"b\"* \"-c\"* \"NEAR(x)\"*")
    );
    assert_eq!(fts_query("  - * \" ", false), None);
    // a combining mark alone is neither a letter nor a digit (JS /[\p{L}\p{N}]/u)
    assert_eq!(fts_query("\u{93e} \u{301}", false), None);
    assert_eq!(
        fts_query("x\u{301}", false).as_deref(),
        Some("\"x\u{301}\"*")
    );
    assert_eq!(
        fts_query("deploy proxy", true).as_deref(),
        Some("\"deploy\"* OR \"proxy\"*")
    );
}

// Ported from search.test.ts "hits carry the alert data of their task ...; taskless hits carry none"
#[tokio::test]
async fn hits_carry_the_alert_data_of_their_task() {
    let f = fx().await;
    let t = f
        .mk(
            "Narwhalquest",
            json!({"dueDate": "2026-01-02", "subtasks": ["narwhalquest step"]}),
        )
        .await;
    f.sql(
        "UPDATE tasks SET status = 'in_progress', assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &t],
    )
    .await;
    f.sql(
        "INSERT INTO questions (id, project_id, task_id, question, created_at, updated_at) VALUES ('q1', ?, ?, 'Which narwhalquest?', 't', 't')",
        &[&f.project.id, &t],
    )
    .await;
    f.sql(
        "INSERT INTO project_notes (project_id, text, version, updated_at) VALUES (?, 'narwhalquest chatter', 1, 't')",
        &[&f.project.id],
    )
    .await;
    f.sql(
        "UPDATE agents SET stale_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
        &[&f.agent],
    )
    .await;
    let hits = f.find("narwhalquest", json!({})).await;
    for kind in [SearchKind::Task, SearchKind::Subtask] {
        let h = hits.iter().find(|h| h.kind == kind).unwrap();
        assert_eq!(h.open_questions, Some(1));
        assert_eq!(h.orphaned, Some(true));
        assert_eq!(h.due_date, Some(Some("2026-01-02".into())));
        let a = h.assigned_agent.clone().unwrap().unwrap();
        assert_eq!(
            (a.id, a.name, a.stale_at),
            (
                f.agent.clone(),
                "alice".into(),
                Some("2026-01-01T00:00:00.000Z".into())
            )
        );
    }
    let notes = hits
        .iter()
        .find(|h| h.kind == SearchKind::ProjectNotes)
        .unwrap();
    assert_eq!(
        (
            notes.open_questions,
            notes.orphaned,
            &notes.due_date,
            &notes.assigned_agent
        ),
        (None, None, &None, &None)
    );
    // the task id finds the task first, with the same data
    assert_eq!(f.find(&t, json!({})).await[0].open_questions, Some(1));
    // a task without due date or assignee carries explicit nulls, as Node
    let free = f.mk("Freeplain", json!({})).await;
    let h = &f.find(&free, json!({})).await[0];
    assert_eq!(
        (h.due_date.clone(), h.assigned_agent.clone()),
        (Some(None), Some(None))
    );
    let json = serde_json::to_value(h).unwrap();
    assert_eq!(json["dueDate"], Value::Null);
    assert!(json.get("assignedAgent").is_some());
}

// Ported from search.test.ts "ANDs the words by default; anyWord (and the hybrid anyWordFallback) match any word"
#[tokio::test]
async fn ands_the_words_unless_any_word_and_hybrid_falls_back_to_fts() {
    let f = fx().await;
    let t = f.mk("Quibblefrax importer", json!({})).await;
    let q: SearchQuery = serde_json::from_value(
        json!({"q": "quibblefrax importer unrelated words from a long description", "mode": "hybrid"}),
    )
    .unwrap();
    let all = VisibleProjects::All;
    assert!(
        f.search
            .search(&q, &all, false)
            .await
            .unwrap()
            .results
            .is_empty()
    );
    let any = f.search.search(&q, &all, true).await.unwrap();
    assert_eq!(any.results.iter().map(|h| &h.id).collect::<Vec<_>>(), [&t]);
    assert!(
        f.search
            .search_hybrid(&q, &all, false)
            .await
            .unwrap()
            .results
            .is_empty()
    );
    let hy = f.search.search_hybrid(&q, &all, true).await.unwrap();
    assert_eq!(hy.mode, Some(SearchMode::Fts));
    assert_eq!(hy.results.iter().map(|h| &h.id).collect::<Vec<_>>(), [&t]);
}

// Ported from search.test.ts "finds tasks by title, description and notes, marks the matches and ranks title hits first"
#[tokio::test]
async fn marks_matches_and_ranks_title_hits_first() {
    let f = fx().await;
    let in_body = f
        .mk(
            "Unrelated",
            json!({"description": "The blue/green proxy drains"}),
        )
        .await;
    let in_title = f.mk("Caddy proxy in front", json!({})).await;
    let hits = f.find("proxy", json!({})).await;
    assert_eq!(
        hits.iter().map(|h| h.id.clone()).collect::<Vec<_>>(),
        [in_title.clone(), in_body.clone()]
    );
    assert_eq!(hits[0].title, format!("Caddy {S}proxy{E} in front"));
    assert_eq!(hits[0].project_name, "demo");
    assert_eq!(hits[0].task_title.as_deref(), Some("Caddy proxy in front"));
    assert_eq!(hits[0].task_status, Some(Status::Todo));
    assert!(!hits[0].archived);
    assert_eq!(hits[0].from_name, None);
    assert_eq!(
        hits[1].snippet,
        format!("The blue/green {S}proxy{E} drains")
    );
    // only the title matched: the snippet is dropped
    assert_eq!(hits[0].snippet, "");
    assert!(
        hits.iter()
            .all(|h| h.date.is_some() && h.score.is_none() && h.cosine.is_none())
    );
}

// Ported from search.test.ts "matches word prefixes, all words, and Polish text without diacritics"
#[tokio::test]
async fn matches_prefixes_all_words_and_polish_without_diacritics() {
    let f = fx().await;
    let t = f.mk("Paleta poleceń z wyszukiwaniem", json!({})).await;
    f.mk("Paleta kolorów", json!({})).await;
    assert_eq!(f.keys("polecen").await, [format!("task:{t}")]);
    assert_eq!(f.keys("pal wysz").await, [format!("task:{t}")]);
    assert_eq!(f.find("pal", json!({})).await.len(), 2);
}

// Ported from search.test.ts "finds task comments with the author, and drops them after a soft delete" and "leaves out
// deleted tasks and subtasks until they are restored"
#[tokio::test]
async fn comments_are_found_and_deleted_tasks_are_left_out() {
    let f = fx().await;
    let t = f
        .mk("Parent pelican", json!({"subtasks": ["pelican step"]}))
        .await;
    f.sql(
        "INSERT INTO task_comments (id, task_id, body, agent_id, agent_name, created_at) VALUES ('c1', ?, 'Spotted a capybara', ?, 'alice', 't')",
        &[&t, &f.agent],
    )
    .await;
    let h = &f.find("capybara", json!({})).await[0];
    assert_eq!(
        (kind_str(&h.kind), h.id.as_str(), h.from_name.as_deref()),
        ("comment".into(), "c1", Some("alice"))
    );
    assert_eq!(h.task_id.as_deref(), Some(t.as_str()));
    f.sql("DELETE FROM task_comments WHERE id = 'c1'", &[])
        .await;
    assert!(f.find("capybara", json!({})).await.is_empty());

    assert_eq!(f.find("pelican", json!({})).await.len(), 2);
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = ?", &[&t])
        .await;
    assert!(f.find("pelican", json!({})).await.is_empty());
    f.sql("UPDATE tasks SET deleted_at = NULL WHERE id = ?", &[&t])
        .await;
    f.sql(
        "UPDATE subtasks SET deleted_at = 't' WHERE task_id = ?",
        &[&t],
    )
    .await;
    assert_eq!(f.find("pelican", json!({})).await.len(), 1);
}

// Ported from search.test.ts "a task id finds that task first, filters by project and caps at limit" and "kinds limits
// the hits ..., also drops the exact task hit"
#[tokio::test]
async fn id_and_key_find_the_task_first_and_filters_apply() {
    let f = fx().await;
    let a = f.mk("heron one", json!({})).await;
    f.mk("heron two", json!({})).await;
    assert_eq!(f.keys(&a).await, [format!("task:{a}")]);
    assert_eq!(f.keys(&format!("#{a}")).await, [format!("task:{a}")]);
    assert_eq!(f.find("heron", json!({})).await.len(), 2);
    assert_eq!(f.find("heron", json!({"limit": 1})).await.len(), 1);
    assert_eq!(f.find("heron", json!({"projectId": "nope"})).await.len(), 0);
    assert!(f.find("\"", json!({})).await.is_empty());

    let key = f.find(&a, json!({})).await[0].task_key.clone().unwrap();
    assert_eq!(f.keys(&key).await, [format!("task:{a}")]);
    assert_eq!(f.keys(&key.to_lowercase()).await, [format!("task:{a}")]);
    assert_eq!(f.find(&key, json!({"kinds": ["decision"]})).await.len(), 0);
    assert_eq!(f.find("heron", json!({"kinds": ["task"]})).await.len(), 2);
    assert_eq!(
        f.find("heron", json!({"kinds": ["message"]})).await.len(),
        0
    );
    // visibility: a project outside the visible set hides its hits
    let q: SearchQuery = serde_json::from_value(json!({"q": "heron"})).unwrap();
    let none = VisibleProjects::Some(Default::default());
    assert!(
        f.search
            .search(&q, &none, false)
            .await
            .unwrap()
            .results
            .is_empty()
    );
}

// The `related` hints: any word of title + description, own task excluded, only the knowledge kinds.
#[tokio::test]
async fn related_matches_any_word_and_excludes_the_own_task() {
    let f = fx().await;
    let own = f.mk("Quibblefrax importer", json!({})).await;
    let other = f.mk("Old quibblefrax work", json!({})).await;
    let vis = VisibleProjects::All;
    let hits = f
        .search
        .related(
            &f.project.id,
            "quibblefrax importer",
            Some("with many unrelated words"),
            std::slice::from_ref(&own),
            &vis,
        )
        .await;
    assert_eq!(
        hits.iter().map(|h| h.id.clone()).collect::<Vec<_>>(),
        [other]
    );
    assert!(
        f.search
            .related(&f.project.id, "  ", None, &[], &vis)
            .await
            .is_empty()
    );
}

/// The service on PostgreSQL: the exact hits, the full-text hits with their marks and the alert data. Rows are written
/// by SQL, so this does not depend on the services that write them.
#[tokio::test]
async fn pg_search_finds_marks_and_alerts() {
    awm_db::pgtest::with_pg(|pool| async move {
        let server = std::env::var("AWM_TEST_DATABASE_URL").unwrap();
        let (server, _) = server.rsplit_once('/').unwrap();
        let name: String = awm_db::sqlx::query_scalar("SELECT current_database()::text")
            .fetch_one(&pool)
            .await
            .unwrap();
        let db = Db::<ServerEvent>::open(format!("{server}/{name}"))
            .await
            .unwrap();
        db.migrate().await.unwrap();
        awm_db::sqlx::raw_sql(
            "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p', 'demo', 'DEMO', 't', 't');
             INSERT INTO tasks (id, project_id, title, description, number, created_at, updated_at)
               VALUES ('task-one-0001', 'p', 'Paleta poleceń', 'The blue/green proxy drains', 7, 't', 't');
             INSERT INTO questions (id, project_id, task_id, question, created_at, updated_at)
               VALUES ('q1', 'p', 'task-one-0001', 'Which?', 't', 't');",
        )
        .execute(&pool)
        .await
        .unwrap();
        let search = Services::new(ServiceContext::new(db.clone(), EventBus::new()))
            .start()
            .get::<SearchService>();
        let find = async |input: Value, visible: &VisibleProjects| {
            let query: SearchQuery = serde_json::from_value(input).unwrap();
            search.search(&query, visible, false).await.unwrap().results
        };
        let all = VisibleProjects::All;

        let hits = find(json!({"q": "polecen", "kinds": ["task"], "projectId": "p"}), &all).await;
        assert_eq!(hits[0].title, format!("Paleta {S}poleceń{E}"));
        assert_eq!(hits[0].snippet, "");
        assert_eq!(hits[0].open_questions, Some(1));
        assert_eq!(hits[0].task_key.as_deref(), Some("DEMO-7"));
        let hits = find(json!({"q": "green prox"}), &all).await;
        assert_eq!(hits[0].snippet, format!("The blue/{S}green{E} {S}proxy{E} drains"));
        // the key in any case, and the id, name the task
        for q in ["demo-7", "#task-one-0001"] {
            assert_eq!(find(json!({"q": q}), &all).await[0].id, "task-one-0001");
        }
        let none = VisibleProjects::Some(Default::default());
        assert!(find(json!({"q": "demo-7"}), &none).await.is_empty());
        assert!(find(json!({"q": "proxy"}), &none).await.is_empty());
        db.pool().close().await;
    })
    .await;
}

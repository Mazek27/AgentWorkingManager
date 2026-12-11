//! Ported cases of `task-due.test.ts`, `task-fields.test.ts`, `task-parent.test.ts` and `services.test.ts` that
//! exercise `TasksService::list` / `page` (filters, sort orders, keyset cursor, `total`, views).

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::container::Services;
use crate::services::context::{Actor, ServiceContext};
use crate::services::tasks::{CreateOpts, TaskPageItems, TasksService};
use awm_db::Db;
use awm_shared::model_a::Project;
use awm_shared::model_b::TaskListView;
use awm_shared::model_c::TaskPageQuery;
use awm_shared::model_d::ServerEvent;
use serde_json::{Value, json};
use std::sync::Arc;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TasksService>,
    project: Project,
    agent: String,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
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
        svc: services.get::<TasksService>(),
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
        self.svc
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
        let mut query = awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q.to_string()));
        for b in binds {
            query = query.bind(b.to_string());
        }
        query.execute(self.ctx.db.pool()).await.unwrap();
    }

    async fn list(&self, filter: Value) -> Vec<String> {
        let f = serde_json::from_value(filter).unwrap();
        titles(&self.svc.list(&self.project.id, &f, None).await.unwrap())
    }

    async fn page(&self, q: Value) -> TaskPageItems {
        let q: TaskPageQuery = serde_json::from_value(q).unwrap();
        self.svc.page(&self.project.id, &q).await.unwrap()
    }

    async fn page_err(&self, q: Value) -> String {
        let q: TaskPageQuery = serde_json::from_value(q).unwrap();
        self.svc
            .page(&self.project.id, &q)
            .await
            .unwrap_err()
            .to_string()
    }
}

fn titles(items: &TaskListItems) -> Vec<String> {
    match items {
        TaskListItems::Full(v) => v.iter().map(|t| t.title.clone()).collect(),
        TaskListItems::Card(v) => v.iter().map(|t| t.title.clone()).collect(),
        TaskListItems::Graph(v) => v.iter().map(|t| t.title.clone()).collect(),
    }
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

/// Walks every page of `query` and returns the titles in order.
async fn walk(f: &Fx, query: Value) -> (Vec<String>, i64) {
    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut q = query.clone();
        if let Some(c) = &cursor {
            q["cursor"] = json!(c);
        }
        let p = f.page(q).await;
        seen.extend(titles(&p.items));
        match p.next_cursor {
            Some(c) => cursor = Some(c),
            None => return (seen, p.total),
        }
    }
}

// Ported from task-due.test.ts "overdue / soon / none / any (UTC today by default, `today` overrides)"
#[tokio::test]
async fn due_filter_overdue_soon_none_any() {
    let f = fx().await;
    f.mk("past", json!({"dueDate": "2026-10-12"})).await;
    f.mk("today", json!({"dueDate": "2026-10-13"})).await;
    f.mk("in2", json!({"dueDate": "2026-10-15"})).await;
    f.mk("in3", json!({"dueDate": "2026-10-16"})).await;
    f.mk("none", json!({})).await;
    let done = f.mk("done-past", json!({"dueDate": "2026-10-01"})).await;
    f.sql("UPDATE tasks SET status = 'done' WHERE id = ?", &[&done])
        .await;
    let arch = f
        .mk("archived-past", json!({"dueDate": "2026-10-01"}))
        .await;
    f.sql(
        "UPDATE tasks SET status = 'done', archived_at = 't' WHERE id = ?",
        &[&arch],
    )
    .await;
    let del = f.mk("deleted-past", json!({"dueDate": "2026-10-01"})).await;
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = ?", &[&del])
        .await;
    let t = "2026-10-13";
    assert_eq!(
        f.list(json!({"due": "overdue", "today": t})).await,
        s(&["past"])
    );
    assert_eq!(
        sorted(f.list(json!({"due": "soon", "today": t})).await),
        s(&["in2", "today"])
    );
    assert_eq!(f.list(json!({"due": "none"})).await, s(&["none"]));
    assert_eq!(
        sorted(f.list(json!({"due": "any"})).await),
        s(&["done-past", "in2", "in3", "past", "today"])
    );
    // Archived tasks are never overdue, even with includeArchived.
    assert_eq!(
        f.list(json!({"due": "overdue", "includeArchived": true, "today": t}))
            .await,
        s(&["past"])
    );
    assert_eq!(
        sorted(
            f.list(json!({"due": "overdue", "today": "2026-10-16"}))
                .await
        ),
        s(&["in2", "past", "today"])
    );
    assert_eq!(
        f.list(json!({"due": "soon", "today": "2026-10-16"})).await,
        s(&["in3"])
    );
}

// Ported from task-due.test.ts "walks dated tasks ascending, then undated ones, each task exactly once, at every page size"
#[tokio::test]
async fn due_sort_walks_dated_then_undated_at_every_page_size() {
    let f = fx().await;
    for (title, due) in [
        ("n1", None),
        ("d20", Some("2026-10-20")),
        ("d15a", Some("2026-10-15")),
        ("n2", None),
        ("d15b", Some("2026-10-15")),
        ("d01", Some("2026-10-01")),
        ("n3", None),
    ] {
        f.mk(title, due.map_or(json!({}), |d| json!({"dueDate": d})))
            .await;
    }
    let expected = s(&["d01", "d15a", "d15b", "d20", "n1", "n2", "n3"]);
    for limit in [1, 2, 3, 4, 10] {
        let (seen, total) = walk(&f, json!({"sort": "due", "limit": limit})).await;
        assert_eq!((limit, seen), (limit, expected.clone()));
        assert_eq!(total, 7);
    }
    let filtered = f
        .page(json!({"sort": "due", "due": "overdue", "today": "2026-10-16"}))
        .await;
    assert_eq!(titles(&filtered.items), s(&["d01", "d15a", "d15b"]));
}

// Ported from task-due.test.ts "rejects a cursor from another sort"
#[tokio::test]
async fn cursor_from_another_sort_is_rejected() {
    let f = fx().await;
    for t in ["a", "b", "c"] {
        f.mk(t, json!({})).await;
    }
    let board = f.page(json!({"limit": 1})).await;
    let c = board.next_cursor.clone().unwrap();
    let msg = "Invalid cursor: pass the nextCursor of the previous page";
    assert_eq!(
        f.page_err(json!({"sort": "due", "limit": 1, "cursor": c}))
            .await,
        msg
    );
    let due = f.page(json!({"sort": "due", "limit": 1})).await;
    assert_eq!(
        f.page_err(json!({"sort": "priority", "limit": 1, "cursor": due.next_cursor.unwrap()}))
            .await,
        msg
    );
    assert_eq!(
        f.page_err(json!({"limit": 1, "cursor": "not-a-cursor"}))
            .await,
        msg
    );
}

// Ported from services.test.ts "page: cursor is base64url JSON {k,p,c,i}; board order walk; total counts every match"
#[tokio::test]
async fn board_cursor_is_base64url_json_and_walk_is_complete() {
    use base64::Engine;
    let f = fx().await;
    for t in ["a", "b", "c", "d", "e"] {
        f.mk(t, json!({})).await;
    }
    let p = f.page(json!({"limit": 2})).await;
    assert_eq!(p.total, 5);
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(p.next_cursor.unwrap())
        .unwrap();
    let v: Value = serde_json::from_slice(&raw).unwrap();
    let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["k", "p", "c", "i"]);
    assert_eq!(v["k"], "board");
    let (seen, total) = walk(&f, json!({"limit": 2})).await;
    assert_eq!(seen, s(&["a", "b", "c", "d", "e"]));
    assert_eq!(total, 5);
}

// Ported from services.test.ts "page: priority order, then board order"
#[tokio::test]
async fn priority_sort_orders_by_priority_then_board() {
    let f = fx().await;
    f.mk("c3", json!({"priority": "p3"})).await;
    f.mk("a1", json!({"priority": "p1"})).await;
    f.mk("b1", json!({"priority": "p1"})).await;
    f.mk("z0", json!({"priority": "p0"})).await;
    for limit in [1, 3] {
        let (seen, _) = walk(&f, json!({"sort": "priority", "limit": limit})).await;
        assert_eq!(seen, s(&["z0", "a1", "b1", "c3"]));
    }
    assert_eq!(
        f.list(json!({"priority": ["p1", "p0"]})).await,
        s(&["a1", "b1", "z0"])
    );
}

// Ported from task-fields.test.ts "sort=field:<id>: values ascending (text case-insensitive), tasks without one last"
#[tokio::test]
async fn field_sort_orders_by_value_and_pages() {
    let f = fx().await;
    let pid = f.project.id.clone();
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_txt', ?, 'Note', 'text', '[]', 0, 0, 1, 0, 0, 't', 't')",
        &[&pid],
    )
    .await;
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_num', ?, 'Size', 'number', '[]', 0, 0, 1, 0, 1, 't', 't')",
        &[&pid],
    )
    .await;
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_multi', ?, 'Tags', 'multi_choice', '[{\"id\":\"o1\",\"name\":\"x\",\"color\":\"red\"}]', 0, 0, 1, 0, 2, 't', 't')",
        &[&pid],
    )
    .await;
    let mut ids = Vec::new();
    for t in ["t1", "t2", "t3", "t4", "t5"] {
        ids.push(f.mk(t, json!({})).await);
    }
    for (id, txt, num) in [
        (&ids[0], Some("banana"), Some("2.5")),
        (&ids[1], Some("Apple"), Some("10")),
        (&ids[2], None, Some("2.5")),
        (&ids[3], Some("cherry"), None),
    ] {
        if let Some(txt) = txt {
            f.sql(
                "INSERT INTO task_field_values (task_id, field_id, value_text, updated_at) VALUES (?, 'f_txt', ?, 't')",
                &[id, txt],
            )
            .await;
        }
        if let Some(n) = num {
            f.sql(
                &format!("INSERT INTO task_field_values (task_id, field_id, value_num, updated_at) VALUES (?, 'f_num', {n}, 't')"),
                &[id],
            )
            .await;
        }
    }
    for limit in [1, 2, 10] {
        let (seen, total) = walk(&f, json!({"sort": "field:f_txt", "limit": limit})).await;
        assert_eq!(seen, s(&["t2", "t1", "t4", "t3", "t5"]), "limit {limit}");
        assert_eq!(total, 5);
        let (seen, _) = walk(&f, json!({"sort": "field:f_num", "limit": limit})).await;
        assert_eq!(seen, s(&["t1", "t3", "t2", "t4", "t5"]), "limit {limit}");
    }
    // Errors: unknown, archived, unsortable field; a cursor of another field.
    assert_eq!(
        f.page_err(json!({"sort": "field:nope"})).await,
        "Invalid sort: unknown field nope"
    );
    assert_eq!(
        f.page_err(json!({"sort": "field:f_multi"})).await,
        "Invalid sort: field Tags (multi_choice) cannot be sorted"
    );
    f.sql(
        "UPDATE custom_fields SET archived_at = 't' WHERE id = 'f_num'",
        &[],
    )
    .await;
    assert_eq!(
        f.page_err(json!({"sort": "field:f_num"})).await,
        "Invalid sort: field Size is archived"
    );
    let c = f
        .page(json!({"sort": "field:f_txt", "limit": 1}))
        .await
        .next_cursor
        .unwrap();
    assert_eq!(
        f.page_err(json!({"sort": "field:f_num", "cursor": c.clone()}))
            .await,
        "Invalid sort: field Size is archived"
    );
    f.sql(
        "UPDATE custom_fields SET archived_at = NULL WHERE id = 'f_num'",
        &[],
    )
    .await;
    assert_eq!(
        f.page_err(json!({"sort": "field:f_num", "cursor": c}))
            .await,
        "Invalid cursor: pass the nextCursor of the previous page"
    );
}

// Ported from task-fields.test.ts "fields filter: in / bool / range / none / any, ANDed; wrong expression is invalid"
#[tokio::test]
async fn fields_filter_matches_and_rejects_wrong_expressions() {
    let f = fx().await;
    let pid = f.project.id.clone();
    f.sql(
        "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
         VALUES ('f_num', ?, 'Size', 'number', '[]', 0, 0, 1, 0, 0, 't', 't')",
        &[&pid],
    )
    .await;
    let a = f.mk("small", json!({})).await;
    let b = f.mk("big", json!({})).await;
    f.mk("unset", json!({})).await;
    for (id, n) in [(&a, "1"), (&b, "9")] {
        f.sql(
            &format!("INSERT INTO task_field_values (task_id, field_id, value_num, updated_at) VALUES (?, 'f_num', {n}, 't')"),
            &[id],
        )
        .await;
    }
    let range = |min: &str, max: &str| json!({"fields": [{"op": "range", "fieldId": "f_num", "min": min, "max": max}]});
    assert_eq!(f.list(range("5", "10")).await, s(&["big"]));
    assert_eq!(
        f.list(json!({"fields": [{"op": "none", "fieldId": "f_num"}]}))
            .await,
        s(&["unset"])
    );
    assert_eq!(
        f.list(json!({"fields": [{"op": "any", "fieldId": "f_num"}]}))
            .await,
        s(&["small", "big"])
    );
    // An unknown field matches nothing.
    assert!(
        f.list(json!({"fields": [{"op": "any", "fieldId": "ghost"}]}))
            .await
            .is_empty()
    );
    let bad: awm_shared::model_b::TaskFilter = serde_json::from_value(
        json!({"fields": [{"op": "bool", "fieldId": "f_num", "bool": true}]}),
    )
    .unwrap();
    let err = f
        .svc
        .list(&f.project.id, &bad, None)
        .await
        .unwrap_err()
        .to_string();
    assert_eq!(
        err,
        "fields filter on Size (number): true is not valid for this type"
    );
}

// Ported from task-parent.test.ts "parent filter: none / id / key; epic filter"
#[tokio::test]
async fn parent_and_epic_filters() {
    let f = fx().await;
    let epic = f.mk("epic", json!({})).await;
    let kid = f.mk("kid", json!({})).await;
    f.mk("loose", json!({})).await;
    f.sql(
        "UPDATE tasks SET parent_id = ? WHERE id = ?",
        &[&epic, &kid],
    )
    .await;
    assert_eq!(f.list(json!({"parent": epic.clone()})).await, s(&["kid"]));
    assert_eq!(
        f.list(json!({"parent": "none"})).await,
        s(&["epic", "loose"])
    );
    assert_eq!(f.list(json!({"epic": true})).await, s(&["epic"]));
    // By task key.
    let key = format!("{}-1", f.project.key.clone().unwrap());
    assert_eq!(f.list(json!({"parent": key})).await, s(&["kid"]));
    // A parent in the trash counts as no parent.
    f.sql("UPDATE tasks SET deleted_at = 't' WHERE id = ?", &[&epic])
        .await;
    assert_eq!(
        f.list(json!({"parent": "none"})).await,
        s(&["kid", "loose"])
    );
}

// Ported from services.test.ts "list filters: status, assignee, milestone, label, search (LIKE-escaped, subtask text)"
#[tokio::test]
async fn status_agent_milestone_label_and_search_filters() {
    let f = fx().await;
    let pid = f.project.id.clone();
    let a = f
        .mk("100% done_ish", json!({"subtasks": ["write docs"]}))
        .await;
    let b = f.mk("beta", json!({})).await;
    let c = f.mk("gamma", json!({})).await;
    f.sql("UPDATE tasks SET status = 'blocked' WHERE id = ?", &[&b])
        .await;
    f.sql(
        "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &c],
    )
    .await;
    f.sql(
        "INSERT INTO milestones (id, project_id, name, created_at, updated_at) VALUES ('m1', ?, 'v1', 't', 't')",
        &[&pid],
    )
    .await;
    f.sql("UPDATE tasks SET milestone_id = 'm1' WHERE id = ?", &[&a])
        .await;
    f.sql(
        "INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('l1', ?, 'bug', 'red', 't', 't')",
        &[&pid],
    )
    .await;
    f.sql(
        "INSERT INTO task_labels (task_id, label_id, created_at) VALUES (?, 'l1', 't')",
        &[&b],
    )
    .await;
    assert_eq!(f.list(json!({"status": ["blocked"]})).await, s(&["beta"]));
    assert_eq!(
        f.list(json!({"agent": f.agent.clone()})).await,
        s(&["gamma"])
    );
    assert_eq!(
        f.list(json!({"agent": "none"})).await,
        s(&["100% done_ish", "beta"])
    );
    assert_eq!(
        f.list(json!({"milestone": "m1"})).await,
        s(&["100% done_ish"])
    );
    assert_eq!(f.list(json!({"milestone": "none"})).await.len(), 2);
    assert_eq!(f.list(json!({"label": ["l1"]})).await, s(&["beta"]));
    assert_eq!(f.list(json!({"label": "none"})).await.len(), 2);
    // `%` and `_` are literals; a subtask title matches; terms are ANDed.
    assert_eq!(f.list(json!({"q": "100%"})).await, s(&["100% done_ish"]));
    assert_eq!(f.list(json!({"q": "e_i"})).await, s(&["100% done_ish"]));
    assert!(f.list(json!({"q": "%"})).await.len() == 1);
    assert_eq!(
        f.list(json!({"q": "WRITE docs"})).await,
        s(&["100% done_ish"])
    );
    assert!(f.list(json!({"q": "write beta"})).await.is_empty());
}

// Ported from services.test.ts "page: orphaned / needsInput filters in SQL; total; trash order"
#[tokio::test]
async fn orphaned_needs_input_and_trash_order() {
    let f = fx().await;
    let pid = f.project.id.clone();
    let a = f.mk("stale-work", json!({})).await;
    let b = f.mk("asks", json!({})).await;
    f.mk("plain", json!({})).await;
    f.sql(
        "UPDATE tasks SET status = 'in_progress', assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &a],
    )
    .await;
    f.sql("UPDATE agents SET stale_at = 't' WHERE id = ?", &[&f.agent])
        .await;
    f.sql(
        "INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) VALUES ('q1', ?, ?, 'why?', 'open', 't', 't')",
        &[&pid, &b],
    )
    .await;
    let o = f.page(json!({"orphaned": true})).await;
    assert_eq!((titles(&o.items), o.total), (s(&["stale-work"]), 1));
    let n = f.page(json!({"needsInput": true})).await;
    assert_eq!((titles(&n.items), n.total), (s(&["asks"]), 1));
    // Trash: newest deleted first, paged by (deletedAt, rowid); the sort is ignored.
    for (id, at) in [(&a, "2026-01-01"), (&b, "2026-01-03")] {
        f.sql("UPDATE tasks SET deleted_at = ? WHERE id = ?", &[at, id])
            .await;
    }
    let (seen, total) = walk(&f, json!({"deleted": true, "limit": 1, "sort": "due"})).await;
    assert_eq!((seen, total), (s(&["asks", "stale-work"]), 2));
    assert_eq!(
        f.list(json!({"deleted": true})).await,
        s(&["asks", "stale-work"])
    );
}

// Ported from services.test.ts "list / page `view=card` and `view=graph` items"
#[tokio::test]
async fn card_and_graph_views() {
    let f = fx().await;
    let a = f.mk("a", json!({"description": "long text"})).await;
    f.mk("b", json!({})).await;
    f.sql(
        "UPDATE tasks SET assigned_agent_id = ? WHERE id = ?",
        &[&f.agent, &a],
    )
    .await;
    let filter = serde_json::from_value(json!({})).unwrap();
    match f
        .svc
        .list(&f.project.id, &filter, Some(TaskListView::Card))
        .await
        .unwrap()
    {
        TaskListItems::Card(v) => {
            assert_eq!(v.len(), 2);
            let j = serde_json::to_value(&v[0]).unwrap();
            assert!(j.get("description").is_none());
            assert_eq!(j["assignedAgent"]["name"], "alice");
            assert!(j["assignedAgent"].get("projectId").is_none());
        }
        other => panic!("{other:?}"),
    }
    let p = f.page(json!({"view": "graph", "limit": 1})).await;
    assert_eq!(p.total, 2);
    assert!(p.next_cursor.is_some());
    match p.items {
        TaskListItems::Graph(v) => {
            assert_eq!((v[0].title.as_str(), v[0].orphaned), ("a", false));
        }
        other => panic!("{other:?}"),
    }
}
